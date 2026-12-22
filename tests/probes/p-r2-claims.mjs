// R2-5 复验：round-02 claims 补全工件（R1-C-17/18/19 → F-31/F-32/F-33）
// 校验：claims 条目数/ID 完整、三类补全覆盖锚点、关键承诺在源码中确实存在对应实现/文案、round-01 冻结 claims 未被改动（仍为 26 条原文）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const rd = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const c2 = rd('tests/fixtures/claims/round-02.md');
const c1 = rd('tests/fixtures/claims/round-01.md');
const readme = rd('README.md');
const tracker = rd('web/src/pages/Tracker.jsx');
const settings = rd('web/src/pages/Settings.jsx');
const pipeline = rd('web/src/pages/Pipeline.jsx');
const dashboard = rd('web/src/pages/Dashboard.jsx');
const modal = rd('web/src/pages/blocks/ImportModal.jsx');
const api = rd('server/api.mjs');
const skills = rd('server/skills.mjs');

const ids = [...new Set((c2.match(/\|\s*(CL-\d+)\s*\|/g) || []).map(s => s.match(/CL-\d+/)[0]))];
const c1Ids = [...new Set((c1.match(/\|\s*(CL-\d+)\s*\|/g) || []).map(s => s.match(/CL-\d+/)[0]))];
const hasAll = (arr) => arr.every(x => ids.includes(x));
const addClaims = ids.filter(x => +x.slice(3) >= 27);
const checks = {
  claims_total_59: ids.length === 59 && hasAll(c1Ids),
  round01_frozen_kept: c1Ids.length === 26 && c1.includes('`GET /api/agent/next`') && c1.includes('19 表 + FTS5'),
  add_claims_33: addClaims.length === 33,
  anchors_r1c17: ['README.md:100', 'README.md:102', 'README.md:109', 'README.md:110', 'README.md:113', 'README.md:119'].every(a => c2.includes(a)) && ['CL-27', 'CL-28', 'CL-29', 'CL-30', 'CL-31', 'CL-32', 'CL-33', 'CL-34', 'CL-35', 'CL-36', 'CL-37', 'CL-38', 'CL-39', 'CL-40', 'CL-41', 'CL-42'].every(x => ids.includes(x)),
  anchors_r1c18: ['README.md:34', 'README.md:36', 'README.md:48', 'README.md:53', 'README.md:58', 'README.md:68', 'README.md:70', 'README.md:78', 'README.md:128-135'].every(a => c2.includes(a)) && ['CL-43', 'CL-44', 'CL-45', 'CL-46', 'CL-47', 'CL-48', 'CL-49', 'CL-50'].every(x => ids.includes(x)),
  anchors_r1c19: ['Dashboard.jsx:53', 'Pipeline.jsx:81', 'Settings.jsx:167', 'Tracker.jsx:47', 'ImportModal.jsx:19-40'].every(a => c2.includes(a)) && ['CL-51', 'CL-52', 'CL-53', 'CL-54', 'CL-55', 'CL-56', 'CL-57', 'CL-58', 'CL-59'].every(x => ids.includes(x)),
  updated_state_terms: c2.includes('POST /api/agent/next') && c2.includes('21 张业务表') && c2.includes('默认关') && c2.includes('paperflow.sqlite'),
  readme_matches: readme.includes('`POST /api/agent/next`') && readme.includes('22 张业务表') && readme.includes('默认关；设为') && readme.includes('paperflow.sqlite') && readme.includes('exa-search.mjs') && readme.includes('重评等级与 AI 署名'),
  ui_matches: dashboard.includes('三种桥接之一接管') && dashboard.includes('等待期间释放并发槽')
    && pipeline.includes('默认只捞取「AI 攻克开放难题」与「事件台账材料」')
    && settings.includes('全链失败则生成 Agent 任务') && settings.includes('POST /api/agent/next') && settings.includes('最多 2000 篇') && settings.includes('CJK ×1.1 + 其他字符 /3.4')
    && /f\.deepReadConcurrency\s*\?\?\s*2/.test(tracker) && !/f\.deepReadConcurrency\s*\?\?\s*8/.test(tracker) && tracker.includes('f.autoDeepRead === true') && tracker.includes("f.deepReadScope || 'hub'") && tracker.includes('f.hubs !== false') && tracker.includes('type="password"')
    && modal.includes('支持 arxiv.org/abs、arXiv PDF、DOI 或 OpenAlex 地址；无需代理') && modal.includes('重复导入会识别为已存在') && modal.includes('.tex / .zip / .tar.gz'),
  api_routes_match: ['/api/tracker/event-ledger', '/api/tracker/hubs/scan', '/api/tracker/hubs', '/api/tracker/events/:id/verify', '/api/tracker/events/scan', '/api/providers/:id/fetch-models', '/api/agent/handover', '/api/tracker/rescore'].every(r => api.includes(r)),
  skills_defaults_match: skills.includes('autoDeepRead: false') && skills.includes('deepReadConcurrency: 2') && skills.includes('verifyBudget: 40') && skills.includes('progressCap: 40') && skills.includes('progressFeed: true') && skills.includes('github: true'),
  scripts_exist: ['smoke.mjs', 'agent-bridge.mjs', 'export-check.mjs', 'shots.mjs', 'tex-check.mjs', 'peek.mjs', 'exa-search.mjs'].every(f => fs.existsSync(path.join(REPO, 'scripts', f))),
};
const pass = Object.values(checks).every(Boolean);
const out = { generated_at: new Date().toISOString(), pass, claim_ids: ids.length, added: addClaims.length, checks };
const outDir = process.env.PF_OUT_DIR || path.join(REPO, 'tests', 'out'); fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'r2-claims.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(pass ? 0 : 1);
