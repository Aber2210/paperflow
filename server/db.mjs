// PaperFlow — 数据层：SQLite（node:sqlite）+ FTS5。唯一的持久化事实源。
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const DATA_DIR = process.env.PAPERFLOW_DATA || path.join(ROOT, 'data');
// 临时目录默认跟随系统临时目录（台账 F-29：原先硬编码 D: 盘，在没有 D 盘的机器上导入 db.mjs 就会失败）
export const TMP_DIR = process.env.PAPERFLOW_TMP || path.join(os.tmpdir(), 'paperflow');
for (const d of [DATA_DIR, path.join(DATA_DIR, 'pdfs'), path.join(DATA_DIR, 'backups'), TMP_DIR]) fs.mkdirSync(d, { recursive: true });

fs.writeFileSync(path.join(DATA_DIR, 'pdfs', '.gitkeep'), '');

export const db = new DatabaseSync(path.join(DATA_DIR, 'paperflow.sqlite'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 15000;');
// 2026-12-17 卡顿核查：库 1.34GB（docs 694MB / agent_tasks 165MB / papers 160MB / nodes 138MB），
// 而 SQLite 默认页缓存只有 2MB（cache_size=-2000）且未开 mmap → 每次扫描都走 pread 系统调用，
// 冷页时单个列表接口 9–15s；开 64MB 页缓存 + 512MB mmap + 内存临时表后，同样的全表回表查询从 ~0.9s 降到 ~0.3s。
db.exec('PRAGMA cache_size = -65536; PRAGMA mmap_size = 536870912; PRAGMA temp_store = MEMORY;');

db.exec(`
CREATE TABLE IF NOT EXISTS papers (
  id TEXT PRIMARY KEY, source TEXT NOT NULL DEFAULT 'manual', kind TEXT NOT NULL DEFAULT 'paper',
  title TEXT, title_zh TEXT, authors TEXT, year INTEGER, doi TEXT, arxiv_id TEXT, venue TEXT,
  abstract TEXT, pdf_path TEXT, tex_path TEXT, pages INTEGER, published_date TEXT,
  status TEXT NOT NULL DEFAULT 'new', collections TEXT NOT NULL DEFAULT '[]', tags TEXT NOT NULL DEFAULT '[]',
  rating INTEGER, notes TEXT, lab TEXT, field TEXT, tracker_status TEXT, sources TEXT NOT NULL DEFAULT '[]',
  research_type TEXT, meta TEXT NOT NULL DEFAULT '{}', reading TEXT, figures TEXT, created_at TEXT, updated_at TEXT,
  import_type TEXT, url TEXT
);
CREATE INDEX IF NOT EXISTS idx_papers_source ON papers(source);
CREATE INDEX IF NOT EXISTS idx_papers_arxiv ON papers(arxiv_id);
CREATE INDEX IF NOT EXISTS idx_papers_doi ON papers(doi);
CREATE TABLE IF NOT EXISTS docs (paper_id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'manual', color TEXT, icon TEXT, description TEXT, sort INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, paper_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'manual', skill_id TEXT, status TEXT NOT NULL, progress REAL NOT NULL DEFAULT 0,
  current TEXT, started_at TEXT, finished_at TEXT, config TEXT NOT NULL DEFAULT '{}', stats TEXT NOT NULL DEFAULT '{}', trigger TEXT, created_at TEXT);
CREATE INDEX IF NOT EXISTS idx_runs_paper ON runs(paper_id);
CREATE TABLE IF NOT EXISTS nodes (run_id TEXT NOT NULL, key TEXT NOT NULL, title TEXT, phase TEXT, idx INTEGER, status TEXT NOT NULL DEFAULT 'idle',
  model TEXT, tier TEXT, started_at TEXT, finished_at TEXT, tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0, progress TEXT,
  input TEXT, output TEXT, log TEXT, error TEXT, deps TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(run_id, key));
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, ts TEXT NOT NULL, type TEXT, data TEXT);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id);
CREATE TABLE IF NOT EXISTS agent_tasks (id TEXT PRIMARY KEY, run_id TEXT, paper_id TEXT, node_key TEXT, title TEXT, instruction TEXT NOT NULL,
  context TEXT, schema TEXT, est_tokens INTEGER, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT, done_at TEXT, result TEXT, reviewer TEXT);
CREATE TABLE IF NOT EXISTS llm_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, run_id TEXT, node_key TEXT, provider TEXT, model TEXT, tier TEXT,
  tokens_in INTEGER, tokens_out INTEGER, ms INTEGER, ok INTEGER, error TEXT);
CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, name TEXT, protocol TEXT, base_url TEXT, api_key TEXT, enabled INTEGER DEFAULT 1, extra TEXT NOT NULL DEFAULT '{}', sort INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS models (provider_id TEXT, id TEXT, label TEXT, tier TEXT NOT NULL DEFAULT 'medium', enabled INTEGER DEFAULT 1,
  context_window INTEGER DEFAULT 128000, max_output INTEGER DEFAULT 6000, PRIMARY KEY(provider_id, id));
CREATE TABLE IF NOT EXISTS prompts (key TEXT PRIMARY KEY, name TEXT, version TEXT, tier TEXT, system TEXT, user TEXT, notes TEXT, builtin INTEGER DEFAULT 0, updated_at TEXT);
CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, name TEXT, slug TEXT, version TEXT, description TEXT, source TEXT, body TEXT NOT NULL, workflow TEXT, enabled INTEGER DEFAULT 1, is_default INTEGER DEFAULT 0, updated_at TEXT);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS tracker_sources (id TEXT PRIMARY KEY, name TEXT, kind TEXT, cursor TEXT NOT NULL DEFAULT '{}', last_run TEXT, status TEXT, stats TEXT NOT NULL DEFAULT '{}', log TEXT);
CREATE TABLE IF NOT EXISTS tracker_items (id TEXT PRIMARY KEY, paper_id TEXT, kind TEXT NOT NULL DEFAULT 'paper', lab TEXT, field TEXT, event_date TEXT,
  payload TEXT NOT NULL DEFAULT '{}', breakthrough_level INTEGER DEFAULT 0, is_solved INTEGER DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', reason TEXT, late INTEGER DEFAULT 0, created_at TEXT);
CREATE INDEX IF NOT EXISTS idx_ti_lab ON tracker_items(lab);
CREATE INDEX IF NOT EXISTS idx_ti_date ON tracker_items(event_date);
CREATE INDEX IF NOT EXISTS idx_ti_status ON tracker_items(status);
CREATE INDEX IF NOT EXISTS idx_ti_paper ON tracker_items(paper_id);
-- tracker_items 的聚合（trackerOverview / hubOverview）大量按 payload 里的 JSON 字段过滤。
-- 用表达式索引让这些条件走索引，而不是每次全表 + 逐行 json_extract。
-- 实测收益有限（bootstrap 1.556s → 1.38s），真正的瓶颈在 papers 上的多个 COUNT/GROUP BY，
-- 需要靠上层缓存（见问题台账 P-01）解决；索引保留作为基础优化。
CREATE INDEX IF NOT EXISTS idx_ti_hub ON tracker_items(json_extract(payload,'$.hub'));
CREATE INDEX IF NOT EXISTS idx_ti_role ON tracker_items(json_extract(payload,'$.role'));
CREATE INDEX IF NOT EXISTS idx_ti_verification ON tracker_items(json_extract(payload,'$.verification'));
CREATE INDEX IF NOT EXISTS idx_ti_origin ON tracker_items(json_extract(payload,'$.origin'));
CREATE INDEX IF NOT EXISTS idx_ti_family ON tracker_items(json_extract(payload,'$.family.key'));
CREATE TABLE IF NOT EXISTS github_repos (id TEXT PRIMARY KEY, org TEXT, name TEXT, description TEXT, pushed_at TEXT, stars INTEGER DEFAULT 0, url TEXT, language TEXT, created_at_repo TEXT, first_seen TEXT, new INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS bursts (id TEXT PRIMARY KEY, window_start TEXT, window_end TEXT, labs TEXT, paper_ids TEXT, score REAL, title TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS paper_edges (a TEXT, b TEXT, kind TEXT, weight REAL, PRIMARY KEY(a, b, kind));
CREATE INDEX IF NOT EXISTS idx_edges_a ON paper_edges(a);
CREATE INDEX IF NOT EXISTS idx_edges_b ON paper_edges(b);
-- OpenAlex 作品号 → 本地论文 的映射。relate 节点建引用边时需要"库内谁引用了这些 work"，
-- 原先靠全表 LIKE + 逐行 JSON.parse(meta)（1.39 万篇 × 45MB meta，实测单次 71.7 秒且全程阻塞事件循环）。
CREATE TABLE IF NOT EXISTS paper_identifiers (paper_id TEXT PRIMARY KEY, openalex_id TEXT);
CREATE INDEX IF NOT EXISTS idx_paper_identifiers_oa ON paper_identifiers(openalex_id);
CREATE VIRTUAL TABLE IF NOT EXISTS papers_fts USING fts5(paper_id UNINDEXED, title, title_zh, abstract, reading, tags, tokenize='unicode61');
CREATE TABLE IF NOT EXISTS paper_vectors (paper_id TEXT PRIMARY KEY, updated_at TEXT, dim INTEGER NOT NULL DEFAULT 96, vec TEXT NOT NULL);
`);

export const now = () => new Date().toISOString();
export const uid = (p = '') => p + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
// 参数规范化：undefined → NULL；其余不可绑定类型直接抛出带 SQL 的诊断（避免"parameter 1"盲猜）
const bindable = (sql, p) => p.map(v => {
  if (v === undefined) { console.warn('[db] undefined → NULL:', sql.slice(0, 140)); return null; }
  if (v === null) return null;
  const t = typeof v;
  if (t === 'string' || t === 'number' || t === 'bigint' || Buffer.isBuffer(v)) return (typeof v === 'number' && !Number.isFinite(v)) ? null : v;
  if (t === 'boolean') return v ? 1 : 0;
  throw Object.assign(new Error(`SQLite 参数不可绑定（${t}${v && v.constructor ? ':' + v.constructor.name : ''}）→ 请用 S() 序列化。SQL: ${sql.slice(0, 160)}`), { code: 'BAD_BIND' });
});
const wrap = (fn) => (sql, ...p) => { try { return fn(db.prepare(sql), bindable(sql, p)); } catch (e) { if (e.code === 'BAD_BIND' || /cannot be bound|range out of bounds/.test(e.message)) throw e; throw new Error(`${e.message} | SQL: ${sql.slice(0, 200)}`); } };
export const q = wrap((st, p) => st.all(...p));
export const q1 = wrap((st, p) => st.get(...p));
export const run = wrap((st, p) => st.run(...p));
// 显式事务：本机上每条语句自动提交要 10–50ms（逐条落盘），批量写入必须放进一个事务（50 条仅 9ms）
export function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}

// 轻量迁移：已存在的表补充新列
for (const [table, col, def] of [['nodes', 'deps', "TEXT NOT NULL DEFAULT '[]'"], ['agent_tasks', 'claimed_at', 'TEXT'], ['agent_tasks', 'claimed_by', 'TEXT'], ['runs', 'generation', 'INTEGER NOT NULL DEFAULT 0'], ['llm_calls', 'cost', 'REAL DEFAULT 0']]) {
  const has = db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
  if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
// 查重索引：按 DOI / arXiv 号查重是扫描入库的最热路径，没有索引时每条候选都要全表扫描（8000 篇时单次 80–90ms）
// 合并冗余索引（R8-P2-09）：idx_tracker_items_paper 与 idx_ti_paper 定义完全相同，删除前者；
// 旧库上已建好的重复索引由下方 DROP IF EXISTS 清掉。
db.exec(`CREATE INDEX IF NOT EXISTS idx_papers_doi_nocase ON papers(doi COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_papers_arxiv_nocase ON papers(arxiv_id COLLATE NOCASE);
DROP INDEX IF EXISTS idx_tracker_items_paper;`);
// 上传/导入按文件大小定位已有 PDF 时避免逐篇 stat（R8-P2-12）：仅按 id 取 size 的缓存由 import.mjs 维护；
// WAL 下第二连接（备份/外部探针）写库等待上限由 busy_timeout 保证，不再立即 SQLITE_BUSY。
// 调用账本按时间窗查询是排障第一入口（见交接文档 §3/§8.8），原先没有 ts 索引，每次都要全表扫。
// 该表只增不删，随运行量线性增长，索引是必需项而非优化项。
db.exec('CREATE INDEX IF NOT EXISTS idx_llm_calls_ts ON llm_calls(ts);');
db.exec('CREATE INDEX IF NOT EXISTS idx_llm_calls_run ON llm_calls(run_id);');
// 检索向量重建队列（R8-P1-01）：论文文本变化时把 paper id 放进 settings 的 `search.q:<id>` 键
// （settings 已存在，不新增业务表，保持备份 22 表口径）；检索 GET 只读、后台分批嵌入。
for (const trigger of [
  `CREATE TRIGGER IF NOT EXISTS papers_search_queue_ai AFTER INSERT ON papers BEGIN
     INSERT OR REPLACE INTO settings(key,value) VALUES('search.q:' || NEW.id, COALESCE(NEW.updated_at,''));
   END`,
  `CREATE TRIGGER IF NOT EXISTS papers_search_queue_au AFTER UPDATE OF title, abstract, tags, one_line ON papers BEGIN
     INSERT OR REPLACE INTO settings(key,value) VALUES('search.q:' || NEW.id, COALESCE(NEW.updated_at,''));
   END`,
  `CREATE TRIGGER IF NOT EXISTS papers_search_queue_ad AFTER DELETE ON papers BEGIN
     DELETE FROM settings WHERE key='search.q:' || OLD.id;
     DELETE FROM paper_vectors WHERE paper_id=OLD.id;
   END`,
]) db.exec(trigger);
// ---- 2026-12-15：仪表盘卡顿的根因是「缺索引的大表聚合」，不是 json_extract ----
// agent_tasks 只有 ~2 千行却占 160MB（instruction/context/result 存在同一行，单行最大 19.6 万字符），
// 而 /api/health 每次都 COUNT(*) WHERE status='pending' —— 无索引即全表扫 160MB（实测 572~753ms）。
// 加索引后同一查询 2ms，/api/health 由 620ms 降到 6ms。
db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_tasks_status ON agent_tasks(status);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_run ON agent_tasks(run_id);
-- ORDER BY created_at DESC LIMIT n 若没有索引，SQLite 要对 1,989 行「整行」排序（每行可达上百 KB），
-- 实测 640ms；有索引后走 SCAN ... USING INDEX 直接取前 n 行，降到 ~30ms。
CREATE INDEX IF NOT EXISTS idx_agent_tasks_created ON agent_tasks(created_at DESC);`);
// queue 计数带 COALESCE(import_type,'')<>'hub'：索引必须包含 import_type 才能覆盖，否则仍逐行回表（291ms）
db.exec(`CREATE INDEX IF NOT EXISTS idx_papers_queue_cover ON papers(source, tracker_status, status, import_type);
CREATE INDEX IF NOT EXISTS idx_runs_kind_status ON runs(kind, status);
CREATE INDEX IF NOT EXISTS idx_ti_kind_lab ON tracker_items(kind, lab, status);
CREATE INDEX IF NOT EXISTS idx_ti_kind_bt ON tracker_items(kind, breakthrough_level, is_solved);
CREATE INDEX IF NOT EXISTS idx_ti_kind_date ON tracker_items(kind, status, event_date);`);
// 列表 / 统计 / 分面常用列：papers 单行最大 70KB，没有这些索引时每次过滤、排序、分面都要扫全表（1.2 万篇时接口 1–6 秒）
db.exec(`CREATE INDEX IF NOT EXISTS idx_papers_created ON papers(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_papers_published ON papers(published_date DESC);
CREATE INDEX IF NOT EXISTS idx_papers_status ON papers(status);
CREATE INDEX IF NOT EXISTS idx_papers_tracker_status ON papers(tracker_status);
CREATE INDEX IF NOT EXISTS idx_papers_lab ON papers(lab);
CREATE INDEX IF NOT EXISTS idx_papers_field ON papers(field);
CREATE INDEX IF NOT EXISTS idx_papers_collections ON papers(collections);
CREATE INDEX IF NOT EXISTS idx_papers_tags ON papers(tags);
CREATE INDEX IF NOT EXISTS idx_papers_import_type ON papers(import_type);
CREATE INDEX IF NOT EXISTS idx_papers_year ON papers(year);
CREATE INDEX IF NOT EXISTS idx_papers_has_reading ON papers(id) WHERE reading IS NOT NULL;`);
// ---- 2026-12-15 补查：全端点逐语句计时暴露的「缺索引全表扫描」（台账 P 类遗漏）----
// 这些查询在 13,939 篇 / papers 94MB / runs 6.8s 的规模下都是 O(全表)，warm 实测：
//   /api/papers 的 origin 分面 33s、/api/stats 的 byMonth 8.7s 与 scores 3.3s、/api/runs 6.8s、avgMs 2.95s、/api/graph 0.75s。
// 全部改为覆盖/表达式索引，使聚合只读索引条目，不回表、不解析大 JSON。
db.exec(`-- origin 分面：CASE 表达式与 api.mjs 中 paperFilter / listPapers 的写法逐字一致，SQLite 才能匹配到该索引
CREATE INDEX IF NOT EXISTS idx_papers_origin ON papers((CASE WHEN source='tracker' THEN 'tracker' WHEN collections LIKE '%"event-materials"%' THEN 'event' ELSE 'manual' END));
-- 统计按月分布：GROUP BY substr(COALESCE(published_date, created_at),1,7), source 走索引顺序。
-- 2026-12-22 首屏冷读：表达式索引不含原始列时 SQLite 仍对每行 DeferredSeek 回表取 published_date/created_at（实测
-- EXPLAIN 有 DeferredSeek+5 个 Column），/api/stats 首查会扫回整张 papers 表（183MB，OS 页缓存冷时 ~20s）；
-- 把原始列并入索引后才显示 COVERING INDEX；旧定义由下方迁移重建。
CREATE INDEX IF NOT EXISTS idx_papers_month ON papers(substr(COALESCE(published_date, created_at),1,7), source, published_date, created_at);
-- 速读候选（pumpDigest）：只覆盖筛选/排序列，内层子查询只读索引；外层再按 id 取 ≤8 篇详情。
-- 没有它时 ORDER BY 计算列 + SELECT 多列导致整表回表并排序 1.2 万篇，实测单次 7.6s（每 60s tick 一次）。
CREATE INDEX IF NOT EXISTS idx_papers_digest ON papers(status, created_at DESC, source, tracker_status, collections, id);
-- 速读候选的 NOT EXISTS（待处理 digest 任务）按 paper_id 点查；没有它时 1.2 万候选 × 24 条 pending 全部扫 agent_tasks（190MB）
CREATE INDEX IF NOT EXISTS idx_agent_tasks_digest_pending ON agent_tasks(paper_id) WHERE node_key='digest' AND status='pending';
-- 统计评分分布：只取 3 个分数，索引仅覆盖有 reading 的 61 行，避免读取整段 reading 大 JSON
CREATE INDEX IF NOT EXISTS idx_papers_scores ON papers(json_extract(reading,'$.innovation'), json_extract(reading,'$.reproducibility.overall'), json_extract(reading,'$.importance')) WHERE reading IS NOT NULL;
-- 图谱默认排序：importance 降序 + published_date 降序
CREATE INDEX IF NOT EXISTS idx_papers_importance ON papers(COALESCE(json_extract(reading,'$.importance'),0) DESC, published_date DESC);
-- 运行列表：runs 单行含 config/stats 很大，无 created_at 索引时 ORDER BY + LIMIT 要整表排序（实测 6.8s）
CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at DESC);
-- 统计完成运行的平均耗时：覆盖索引 (status, started_at, finished_at)，避免全表扫 runs
CREATE INDEX IF NOT EXISTS idx_runs_status_times ON runs(status, started_at, finished_at);
-- 列表页其余排序项（前端 Library.jsx 提供 title/rating/updated 三种排序）：无索引即整表排序，与 origin 分面同为 30s 级
CREATE INDEX IF NOT EXISTS idx_papers_updated ON papers(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_papers_title_nocase ON papers(title COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_papers_rating ON papers(COALESCE(rating,0) DESC);
-- /api/stats 里剩余两处全表扫描：withPdf 计数（SELECT COUNT(*) WHERE pdf_path IS NOT NULL）与 research_type 分组。
-- 冷页缓存下各约 10s（warm 也各 170ms），是 stats 端点冷启动 23.8s 的主要来源。
CREATE INDEX IF NOT EXISTS idx_papers_pdf ON papers(id) WHERE pdf_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_papers_research_type ON papers(research_type);`);
// ---- 2026-12-17 卡顿核查：过滤列 + 排序列组合索引 / 覆盖索引 ----
// 根因：`/api/papers?origin=tracker` 走 idx_papers_origin 找出 1.37 万条 → 逐行回表取 created_at → 临时 B 树排序，
// 实测 0.8–1.1s（HTTP 2.1–7.8s，冷页 15s）。把排序键并入索引后只需读 20 个索引项。
db.exec(`-- origin 过滤 + 最新导入（Library 默认排序）
CREATE INDEX IF NOT EXISTS idx_papers_origin_created ON papers((CASE WHEN source='tracker' THEN 'tracker' WHEN collections LIKE '%"event-materials"%' THEN 'event' ELSE 'manual' END), created_at DESC);
-- origin 过滤 + 最近更新 / 重要性排序
CREATE INDEX IF NOT EXISTS idx_papers_origin_updated ON papers((CASE WHEN source='tracker' THEN 'tracker' WHEN collections LIKE '%"event-materials"%' THEN 'event' ELSE 'manual' END), updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_papers_origin_importance ON papers((CASE WHEN source='tracker' THEN 'tracker' WHEN collections LIKE '%"event-materials"%' THEN 'event' ELSE 'manual' END), COALESCE(json_extract(reading,'$.importance'),0) DESC, published_date DESC);
-- source 过滤 + 最新导入（?source=tracker 入口）
CREATE INDEX IF NOT EXISTS idx_papers_source_created ON papers(source, created_at DESC);
-- 同期交卷（computeBursts）：覆盖索引，免去 1.1 万次回表取 lab/paper_id
CREATE INDEX IF NOT EXISTS idx_ti_bursts ON tracker_items(kind, status, event_date, lab, paper_id);
-- 时间线默认列表：breakthrough_level DESC, event_date DESC 直接按索引顺序取前 40 行
CREATE INDEX IF NOT EXISTS idx_ti_level_date ON tracker_items(breakthrough_level DESC, event_date DESC);
-- 集合仓库列表：role 过滤 + event_date/level 排序（原先 457 条命中后临时 B 树排序 + 回表，~110ms）
CREATE INDEX IF NOT EXISTS idx_ti_role_date ON tracker_items(json_extract(payload,'$.role'), event_date DESC, breakthrough_level DESC);
-- /api/stats 与 /api/usage 的 llm_calls 聚合覆盖索引（原 idx_llm_calls_agg / idx_llm_calls_day 不含 cost，
-- SUM(cost) 需要逐行回表读取 44k 行 llm_calls，冷页实测 11s+、/api/stats 首屏卡 13–29s）。
-- 2026-12-22 首屏加载优化：把 cost 并入覆盖索引，并按日/月预算查询补表达式覆盖索引，聚合与预算只读索引、不再回表；
-- 旧索引被新索引完全覆盖，DROP 掉避免规划器选中窄索引后又回表以及重复占用空间/写入。
CREATE INDEX IF NOT EXISTS idx_llm_calls_full ON llm_calls(provider, model, tier, tokens_in, tokens_out, ok, ms, cost);
-- 日聚合/日预算：末尾带 ts —— 只有包含 ts 时 SQLite 才把该索引认作覆盖索引（否则每行 DeferredSeek 回表取 ts，实测仅省一半）
CREATE INDEX IF NOT EXISTS idx_llm_calls_day_full ON llm_calls(substr(ts,1,10), tokens_in, tokens_out, cost, ts);
CREATE INDEX IF NOT EXISTS idx_llm_calls_month_cost ON llm_calls(substr(ts,1,7), cost);
DROP INDEX IF EXISTS idx_llm_calls_agg;
DROP INDEX IF EXISTS idx_llm_calls_day;
DROP INDEX IF EXISTS idx_llm_calls_day_cost;
-- /api/runs 列表轻量摘要（2026-12-17）：覆盖索引免去 200 条运行 × 18 节点 = 3600 次回表（nodes 表 138MB，冷页首查 2.7s → 索引全扫）
CREATE INDEX IF NOT EXISTS idx_nodes_list ON nodes(run_id, idx, key, title, status, model);`);
// 迁移（2026-12-22）：旧 idx_papers_month 只有 (表达式, source)，/api/stats 按月分布仍回表读整张 papers 表（冷页 ~20s）；
// 检测到旧定义就地重建为含 published_date/created_at 的覆盖索引（已是新定义时跳过，不重复重建）
{
  const idx = q1("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_papers_month'");
  if (idx && !/source,\s*published_date,\s*created_at\)\s*$/i.test(String(idx.sql || '').trim())) {
    db.exec('DROP INDEX idx_papers_month; CREATE INDEX idx_papers_month ON papers(substr(COALESCE(published_date, created_at),1,7), source, published_date, created_at);');
  }
}
// 速读（digest）：AI 进展材料的 agent 轻量只读结果。与 18 节点精读（docs/agent_tasks 大字段）分开：
// 每篇约 0.5KB，替代 200~300KB 的 deep-read 产出；「每日更新的 AI 进展材料不走管线」改造（2026-12-15）。
db.exec(`CREATE TABLE IF NOT EXISTS briefs (paper_id TEXT PRIMARY KEY, one_line TEXT, points TEXT, why TEXT, caveats TEXT, tags TEXT, data TEXT, via TEXT, reviewer TEXT, created_at TEXT, updated_at TEXT);
CREATE INDEX IF NOT EXISTS idx_briefs_updated ON briefs(updated_at DESC);`);
// 已是对象/数组时原样返回（rowToPaper 产物再传入不得被二次解析成 null）
export const J = (v, d = null) => { if (v == null) return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };
export const S = (v) => v == null ? null : JSON.stringify(v);

export function getSetting(key, dflt) { const r = q1('SELECT value FROM settings WHERE key=?', key); return r ? J(r.value, dflt) : dflt; }
export function setSetting(key, value) { run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, S(value)); }

// ---- 2026-12-17：papers.one_line / importance 物化列 ----
// reading 是一篇 80KB 上下的大 JSON（552 篇已精读共 ~19MB）。事件台账、时间线、图谱、列表每次为几十~几百篇
// 取 json_extract(reading,'$.one_line') 都要整段解析：504 篇实测 270ms（纯 SQLite 侧），单次 /api/tracker/event-ledger 被拖到 0.7–1.8s。
// 把列表/关联真正用到的两个标量落到普通列（写入只发生在 updatePaper 的 reading 补丁，一处维护），读取就是普通列。
{
  const cols = db.prepare('PRAGMA table_info(papers)').all().map(c => c.name);
  if (!cols.includes('one_line')) db.exec('ALTER TABLE papers ADD COLUMN one_line TEXT');
  if (!cols.includes('importance')) db.exec('ALTER TABLE papers ADD COLUMN importance INTEGER');
  if (getSetting('papers.summaryCols', null) !== true) {
    const t0 = Date.now();
    let n = 0;
    db.exec('BEGIN');
    try {
      n = db.prepare("UPDATE papers SET one_line=json_extract(reading,'$.one_line'), importance=json_extract(reading,'$.importance') WHERE reading IS NOT NULL AND json_valid(reading)").run().changes;
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    setSetting('papers.summaryCols', true);
    console.log(`[db] 回填 papers.one_line / importance：${n} 行（${Date.now() - t0}ms）`);
  }
}

export function ftsSync(paperId) {
  const p = q1('SELECT rowid AS rid, id,title,title_zh,abstract,tags,reading FROM papers WHERE id=?', paperId);
  // 按 rowid 删除是 O(1)。paper_id 在 FTS5 里是 UNINDEXED 列，按它删除即使没有匹配行也要扫整张全文表
  // （8000 篇时单次 160ms），而每新建一篇论文都会走这里。
  if (p) run('DELETE FROM papers_fts WHERE rowid=?', p.rid);
  else { const o = q1('SELECT rowid FROM papers_fts WHERE paper_id=? LIMIT 1', paperId); if (o) run('DELETE FROM papers_fts WHERE rowid=?', o.rowid); return; }
  let readingText = '';
  if (p.reading) {
    const r = J(p.reading, {});
    readingText = [r.quick, r.take_home, r.block11, r.block7, r.block2].filter(Boolean).map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ').slice(0, 4000);
  }
  run('INSERT INTO papers_fts(rowid, paper_id,title,title_zh,abstract,reading,tags) VALUES(?,?,?,?,?,?,?)',
    p.rid, paperId, p.title || '', p.title_zh || '', p.abstract || '', readingText, Array.isArray(J(p.tags)) ? J(p.tags).join(' ') : '');
}

// 一次性迁移：全文表历史上按自增 rowid 写入，与 papers.rowid 并不对齐。重建为 rowid = papers.rowid，
// 之后 ftsSync 才能按 rowid 做 O(1) 删除。
if (getSetting('fts.rowidMapped') !== true) {
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM papers_fts');
    const ins = db.prepare('INSERT INTO papers_fts(rowid, paper_id,title,title_zh,abstract,reading,tags) VALUES(?,?,?,?,?,?,?)');
    for (const p of db.prepare('SELECT rowid AS rid, id,title,title_zh,abstract,tags,reading FROM papers').all()) {
      let readingText = ''; if (p.reading) { const r = J(p.reading, {}); readingText = [r.quick, r.take_home, r.block11, r.block7, r.block2].filter(Boolean).map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ').slice(0, 4000); }
      ins.run(p.rid, p.id, p.title || '', p.title_zh || '', p.abstract || '', readingText, Array.isArray(J(p.tags)) ? J(p.tags).join(' ') : '');
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  setSetting('fts.rowidMapped', true);
}

// 全文索引同步兜底（台账 F-10）：此前只有显式调用 ftsSync 的写点会更新 papers_fts，
// 集合仓库重扫（hub.mjs）等 raw UPDATE papers SET title/abstract 会让索引长期陈旧。
// 用触发器保证任何对 FTS 相关列的 INSERT / UPDATE / DELETE 都按 rowid 原子重建该行索引；
// ftsSync 保留为显式重建入口（幂等，触发器与它都按 rowid 删除再插入）。
const FTS_READING_EXPR = `CASE WHEN new.reading IS NOT NULL AND json_valid(new.reading) THEN substr(trim(
  COALESCE(json_extract(new.reading,'$.quick'),'') || ' ' ||
  COALESCE(json_extract(new.reading,'$.take_home'),'') || ' ' ||
  COALESCE(json_extract(new.reading,'$.block11'),'') || ' ' ||
  COALESCE(json_extract(new.reading,'$.block7'),'') || ' ' ||
  COALESCE(json_extract(new.reading,'$.block2'),'')),1,4000) ELSE '' END`;
db.exec(`
CREATE TRIGGER IF NOT EXISTS papers_fts_ai AFTER INSERT ON papers BEGIN
  DELETE FROM papers_fts WHERE rowid = new.rowid;
  INSERT INTO papers_fts(rowid, paper_id, title, title_zh, abstract, reading, tags)
  VALUES (new.rowid, new.id, COALESCE(new.title,''), COALESCE(new.title_zh,''), COALESCE(new.abstract,''), ${FTS_READING_EXPR}, COALESCE(new.tags,''));
END;
CREATE TRIGGER IF NOT EXISTS papers_fts_au AFTER UPDATE OF title, title_zh, abstract, reading, tags ON papers BEGIN
  DELETE FROM papers_fts WHERE rowid = new.rowid;
  INSERT INTO papers_fts(rowid, paper_id, title, title_zh, abstract, reading, tags)
  VALUES (new.rowid, new.id, COALESCE(new.title,''), COALESCE(new.title_zh,''), COALESCE(new.abstract,''), ${FTS_READING_EXPR}, COALESCE(new.tags,''));
END;
CREATE TRIGGER IF NOT EXISTS papers_fts_ad AFTER DELETE ON papers BEGIN
  DELETE FROM papers_fts WHERE rowid = old.rowid;
END;
`);

// R8-P2-09：sqlite_stat1 长期为空，查询规划器按默认选择性估计；打开连接后跑一次有界的 PRAGMA optimize
// （无统计信息且发现需要时才 ANALYZE，代价受 SQLite 内部控制），并随超大表统计信息更新。
try { db.exec('PRAGMA optimize;'); } catch { /* 统计信息更新失败不影响读写 */ }

export function rowToPaper(r) {
  if (!r) return null;
  const out = { ...r };
  for (const k of ['authors', 'collections', 'tags', 'sources', 'meta']) out[k] = J(r[k], k === 'authors' || k === 'sources' ? [] : {});
  out.collections = Array.isArray(out.collections) ? out.collections : [];
  out.tags = Array.isArray(out.tags) ? out.tags : [];
  out.authors = Array.isArray(out.authors) ? out.authors : [];
  out.sources = Array.isArray(out.sources) ? out.sources : [];
  out.reading = J(r.reading, null);
  out.figures = J(r.figures, null);
  // origin：论文归属，决定展示分类与解读路由。
  //   manual  —— 用户手工导入（唯一会优先走外部 provider 的一类）
  //   event   —— 事件台账核实后挂上的可读材料（AI 进展相关，不是「手动导入」）
  //   tracker —— 追踪器自动收录
  out.origin = r.source === 'tracker' ? 'tracker' : (out.collections.includes('event-materials') ? 'event' : 'manual');
  delete out.pdf_path; delete out.tex_path;
  return out;
}
export const PAPER_COLS = 'id,source,kind,title,title_zh,authors,year,doi,arxiv_id,venue,abstract,pages,published_date,status,collections,tags,rating,notes,lab,field,tracker_status,sources,research_type,meta,reading,figures,created_at,updated_at,import_type,url,pdf_path,tex_path';
