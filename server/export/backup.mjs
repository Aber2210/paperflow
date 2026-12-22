// 全库备份（manifest v2）：一致的 SQLite 快照 + 全部业务表 JSON（凭据脱敏）+ PDF/TeX 附件 + 恢复说明/脚本。
// R8-P1-07：
//   · 本模块与 backup-worker.mjs 不再 import db.mjs（避免 worker 启动时跑建目录/DDL/迁移/写 .gitkeep 与 4 组 PRAGMA）；
//     直接以只读连接打开数据库文件（先查存在性，绝不新建空库），显式 busy_timeout=15000；
//   · 每张表的 JSON 用 StatementSync.iterate() 逐行序列化写入 deflate 流并同时计数，不再 `.all()` 整表入内存，
//     manifest.table_counts 直接用遍历计数，省掉每表一次 COUNT(*) 全表扫描；
//   · 先写表 JSON 再写 manifest（zip 条目顺序对恢复无影响，测试按文件名取条目）；
//   · 快照仅脱敏后 VACUUM 一次（清除空闲页里的凭据残留），不再二次压缩整库。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Zip, ZipDeflate, ZipPassThrough, strToU8 } from 'fflate';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const DATA_DIR = process.env.PAPERFLOW_DATA || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'paperflow.sqlite');

export const BACKUP_VERSION = 2;
export const REDACTED = '__REDACTED__';
// 设置键里以 token/secret/password/key 结尾的项视为凭据（budgetTokens 这类普通配置不匹配）
const SECRET_SETTING_RE = /(token|secret|password|key)$/i;
// 凭据键名（任意深度）以 key/token/secret/password 结尾；敏感请求头即使不含这些后缀也脱敏
const SECRET_FIELD_RE = /(key|token|secret|password)$/i;
const SECRET_HEADER_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-auth-token|x-access-token)$/i;
const isSecretKey = (k) => SECRET_FIELD_RE.test(String(k)) || SECRET_HEADER_RE.test(String(k));
const quoteId = (t) => '"' + String(t).replace(/"/g, '""') + '"';
const BUSINESS_TABLES_SQL = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'papers_fts%' ORDER BY name";

// 递归脱敏任意深度的对象/数组（不修改入参）：覆盖 providers.extra.headers.Authorization、extra.nested.api_key 等形状
export function redactExtraValue(v) {
  let hit = false;
  const walk = (x, depth) => {
    if (Array.isArray(x)) return x.map(y => walk(y, depth + 1));
    if (!x || typeof x !== 'object') return x;
    if (depth > 8) { hit = true; return REDACTED; }
    const out = {};
    for (const [k, val] of Object.entries(x)) {
      if (isSecretKey(k)) { out[k] = REDACTED; hit = true; }
      else out[k] = walk(val, depth + 1);
    }
    return out;
  };
  return { value: walk(v, 0), hit };
}

// 轻量只读连接：不触发任何 DDL/PRAGMA 写入，只设 busy_timeout（等待在线库的写锁/长读事务）。
function openLight(file, { readOnly = true } = {}) {
  const conn = new DatabaseSync(file, { readOnly });
  try { conn.exec('PRAGMA busy_timeout = 15000;'); } catch { /* 只读库异常时保留默认 */ }
  return conn;
}

// 业务表清单从 sqlite_master 动态取，避免再次漏表（排除 SQLite 内部表与 FTS 影子表）。
export function businessTables() {
  const conn = openLight(DB_FILE);
  try { return conn.prepare(BUSINESS_TABLES_SQL).all().map(r => r.name); }
  finally { conn.close(); }
}

// JSON 副本脱敏：保持行数不变（对账用），只把凭据值替换为占位符。
function redactRow(table, row) {
  if (table === 'providers') {
    const out = { ...row };
    if (out.api_key) out.api_key = REDACTED;
    if (typeof out.extra === 'string' && out.extra) {
      try {
        const ex = JSON.parse(out.extra);
        if (ex && typeof ex === 'object') {
          const { value, hit } = redactExtraValue(ex);
          if (hit) out.extra = JSON.stringify(value);
        }
      } catch { /* 非法 JSON 的 extra 原样保留 */ }
    }
    return out;
  }
  if (table === 'settings' && SECRET_SETTING_RE.test(String(row.key || ''))) return { ...row, value: row.value ? REDACTED : row.value };
  return row;
}

// 一致的数据库快照：VACUUM INTO 生成时间点一致的私有快照；manifest 计数与 tables/*.json 都从该快照读取，
// 之后再对快照清空凭据并 VACUUM（清除空闲页残留），不触碰在线库。
// 这样并发写入时 manifest / JSON / 快照三者仍来自同一时间点（台账 N-05）。
function openSnapshot(dir) {
  if (!fs.existsSync(DB_FILE)) throw new Error(`数据库文件不存在：${DB_FILE}`);
  const file = path.join(dir, `snap-${process.pid}-${Date.now()}.sqlite`);
  const target = `VACUUM INTO '${file.replace(/'/g, "''")}'`;
  let conn = null, rw = false;
  const openAndPrep = (readOnly) => {
    conn = openLight(DB_FILE, { readOnly });
    rw = !readOnly;
    // 大库逐页拷贝：给连接同样的大页缓存 / mmap，减少 random read（不改库文件）
    try { conn.exec('PRAGMA cache_size = -65536; PRAGMA mmap_size = 536870912; PRAGMA temp_store = MEMORY;'); } catch {}
  };
  try {
    try { openAndPrep(true); }
    catch (e) { if (rw) throw e; try { conn?.close(); } catch {} openAndPrep(false); }
    try { conn.exec(target); }
    catch (e) {
      // 某些文件系统/权限下只读连接无法创建 -shm（WAL 在线库）：退回读写连接（仍不执行任何 DDL）
      if (!rw) { try { conn.close(); } catch {} conn = null; openAndPrep(false); conn.exec(target); }
      else throw e;
    }
  } finally { try { conn?.close(); } catch {} }
  return { file, sdb: new DatabaseSync(file) };
}
// 对快照脱敏并关闭：providers.api_key 置空、extra 递归脱敏（含敏感请求头）、settings 凭据键删除，最后 VACUUM 清残留
function scrubSnapshot(sdb) {
  try {
    // 快照是私有临时文件，无需持久化：关同步 + 内存临时页，VACUUM 重写从数秒降到百毫秒级（R8-2）
    try { sdb.exec('PRAGMA temp_store = MEMORY; PRAGMA synchronous = OFF; PRAGMA cache_size = -65536;'); } catch {}
    const names = new Set(sdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    if (names.has('providers')) {
      sdb.exec("UPDATE providers SET api_key=''");
      const upd = sdb.prepare('UPDATE providers SET extra=? WHERE id=?');
      for (const r of sdb.prepare('SELECT id, extra FROM providers').all()) {
        if (!r.extra) continue;
        try {
          const ex = JSON.parse(r.extra);
          if (!ex || typeof ex !== 'object') continue;
          const { value, hit } = redactExtraValue(ex);
          if (hit) upd.run(JSON.stringify(value), r.id);
        } catch { /* ignore */ }
      }
    }
    if (names.has('settings')) {
      const keys = sdb.prepare('SELECT key FROM settings').all().map(r => r.key).filter(k => SECRET_SETTING_RE.test(String(k || '')));
      const del = sdb.prepare('DELETE FROM settings WHERE key=?');
      for (const k of keys) del.run(k);
    }
    sdb.exec('VACUUM');
  } finally { sdb.close(); }
}

const RESTORE_MD = `# PaperFlow 备份恢复说明（manifest v2）

1. 解压到 PaperFlow 的 data 目录（或任意目录，启动时用环境变量 \`PAPERFLOW_DATA\` 指向它）。若覆盖已有 data/，请先停止服务。
2. 在解压目录运行 \`node restore.mjs\`：把数据库里记录的旧机器附件绝对路径改成当前目录下的实际路径。
3. 启动服务 \`npm start\`（或已配置的服务入口）。
4. 凭据（Provider API Key、GitHub / OpenAlex Token 等）在备份中已脱敏，需在「设置」里重新填写。
5. \`paperflow.sqlite\` 是执行备份时同一时间点的一致 SQLite 快照（VACUUM INTO）；\`tables/*.json\` 与 \`manifest.json\` 的表计数来自该快照（凭据脱敏），用于核对与迁移参考；快照内设置类凭据键已删除、Provider 的 API Key 已置空，恢复后需重新填写。
`;

const RESTORE_SCRIPT = `// PaperFlow 备份恢复辅助脚本：修正附件路径（凭据已在备份中脱敏，需在设置里重新填写）。
// 用法：node restore.mjs [data目录]   （默认脚本所在目录）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(process.argv[2] || here);
const manifestFile = path.join(dir, 'manifest.json');
if (!fs.existsSync(manifestFile)) { console.error('缺少 manifest.json：请在解压后的数据目录中运行'); process.exit(1); }
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const dbFile = path.join(dir, manifest.database || 'paperflow.sqlite');
if (!fs.existsSync(dbFile)) { console.error('缺少数据库快照 ' + dbFile + '；tables/*.json 仅供查阅'); process.exit(1); }
const db = new DatabaseSync(dbFile);
let n = 0;
for (const f of manifest.files || []) {
  const abs = path.join(dir, f.path);
  if (!fs.existsSync(abs)) continue;
  const col = f.kind === 'tex_path' ? 'tex_path' : 'pdf_path';
  n += Number(db.prepare('UPDATE papers SET ' + col + '=? WHERE id=?').run(abs, f.paper_id).changes || 0);
}
db.close();
console.log('已修正 ' + n + ' 条附件路径；数据目录 ' + dir + '。重启 PaperFlow 即可恢复（凭据请重新填写）。');
`;

// 附件清单从快照库读取（与 manifest 计数同一时间点）；文件内容仍从磁盘读取，已丢失的记入 missing_files
function collectAttachments(sdb) {
  const files = []; const missing = []; const seen = new Set();
  const hasPapers = sdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='papers'").get();
  const rows = hasPapers ? sdb.prepare('SELECT id, pdf_path, tex_path FROM papers WHERE pdf_path IS NOT NULL OR tex_path IS NOT NULL').all() : [];
  for (const p of rows) {
    const id = String(p.id).replace(/[^A-Za-z0-9_.-]/g, '_');
    for (const [col, name] of [['pdf_path', `pdfs/${id}.pdf`], ['tex_path', `pdfs/${id}.src`]]) {
      const src = p[col];
      if (!src || seen.has(name)) continue;
      // 附件文件已丢失时不静默跳过：记入 manifest.missing_files，让恢复方知道包不完整（台账 70e40f / BL-26）
      if (!fs.existsSync(src)) { missing.push({ paper_id: p.id, kind: col, source: src }); continue; }
      seen.add(name); files.push({ paper_id: p.id, kind: col, path: name, source: src });
    }
  }
  return { files, missing };
}

function buildArchive(write, snapPath, sdb) {
  let zerr = null;
  const zip = new Zip((err, data) => { if (err) { zerr = err; return; } if (data && data.length) write(data); });
  const deflated = (name) => { const f = new ZipDeflate(name, { level: 4 }); zip.add(f); return f; };
  const stored = (name) => { const f = new ZipPassThrough(name); zip.add(f); return f; };
  const addStr = (f, s, final = true) => f.push(strToU8(s), final);
  const addFile = (name, filePath) => {
    const f = stored(name);
    const fd = fs.openSync(filePath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      if (!size) { f.push(new Uint8Array(0), true); return; }
      let pos = 0;
      while (pos < size) {
        const len = Math.min(1 << 20, size - pos);
        const chunk = Buffer.allocUnsafe(len);
        const n = fs.readSync(fd, chunk, 0, len, pos);
        if (!n) break;
        pos += n;
        f.push(chunk.subarray(0, n), pos >= size);
      }
    } finally { fs.closeSync(fd); }
  };

  const tables = sdb.prepare(BUSINESS_TABLES_SQL).all().map(r => r.name);
  const counts = Object.fromEntries(tables.map(t => [t, 0]));
  const { files: attachments, missing } = collectAttachments(sdb);
  addStr(deflated('RESTORE.md'), RESTORE_MD);
  addStr(deflated('restore.mjs'), RESTORE_SCRIPT);
  // 表 JSON 从快照库逐行流式写出并同时计数（R8-P1-07）：不再 `.all()` 整表入内存，也省掉单独的 COUNT(*) 全表扫描
  for (const t of tables) {
    const f = deflated(`tables/${t}.json`);
    let n = 0;
    f.push(strToU8('['), false);
    const st = sdb.prepare(`SELECT * FROM ${quoteId(t)}`);
    if (typeof st.iterate === 'function') {
      for (const row of st.iterate()) {
        f.push(strToU8((n ? ',' : '') + JSON.stringify(redactRow(t, row))), false);
        n++;
      }
    } else {
      // 旧 Node 无 iterate：按 rowid 分页读取（无 rowid 的虚拟表/例外回退整表）
      const PAGE = 200;
      let off = 0;
      for (;;) {
        const rows = sdb.prepare(`SELECT * FROM ${quoteId(t)} LIMIT ? OFFSET ?`).all(PAGE, off);
        if (!rows.length) break;
        for (const row of rows) { f.push(strToU8((n ? ',' : '') + JSON.stringify(redactRow(t, row))), false); n++; }
        if (rows.length < PAGE) break;
        off += PAGE;
      }
    }
    f.push(strToU8(']'), true);
    counts[t] = n;
  }
  const manifest = {
    app: 'paperflow', version: BACKUP_VERSION, exported_at: new Date().toISOString(),
    database: 'paperflow.sqlite', tables, table_counts: counts,
    files: attachments.map(({ paper_id, kind, path: p }) => ({ paper_id, kind, path: p })),
    missing_files: missing,
    redacted: ['providers.api_key', 'providers.extra(递归 key/token/secret/password 与 Authorization/Cookie 等敏感头)', 'settings.*(token|secret|password|api_key)'],
    restore: '解压到 data/ 目录后重启服务即可恢复数据库与附件；凭据已脱敏需重新填写；若附件路径变化，在解压目录运行 node restore.mjs 修正路径（详见 RESTORE.md）。',
  };
  addStr(deflated('manifest.json'), JSON.stringify(manifest, null, 2));
  for (const a of attachments) addFile(a.path, a.source);
  scrubSnapshot(sdb);
  addFile('paperflow.sqlite', snapPath);
  zip.end();
  if (zerr) throw zerr;
}

// 写到指定文件（供独立 worker 进程调用，避免阻塞主服务事件循环）。
export function backupToFile(outFile) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperflow-backup-'));
  const { file: snap, sdb } = openSnapshot(tmpDir);
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const fd = fs.openSync(outFile, 'w');
    try { buildArchive((chunk) => fs.writeSync(fd, chunk), snap, sdb); }
    finally { fs.closeSync(fd); }
  } catch (e) {
    try { fs.unlinkSync(outFile); } catch {}
    throw e;
  } finally { try { sdb.close(); } catch { /* scrubSnapshot 已关闭 */ } fs.rmSync(tmpDir, { recursive: true, force: true }); }
}

// 同步内存版本（模块调用/测试用；HTTP 路由走 worker + backupToFile）。
export function backupZip() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperflow-backup-'));
  const { file: snap, sdb } = openSnapshot(tmpDir);
  try {
    const chunks = [];
    buildArchive((chunk) => chunks.push(Buffer.from(chunk)), snap, sdb);
    return Buffer.concat(chunks);
  } finally { try { sdb.close(); } catch { /* scrubSnapshot 已关闭 */ } fs.rmSync(tmpDir, { recursive: true, force: true }); }
}
