// R2-1 复验：README/UI 文案与默认值一致性（BL-30 + R1-C-17/18/19 伴随事实错误）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const rd = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const readme = rd('README.md');
const tracker = rd('web/src/pages/Tracker.jsx');
const pipeline = rd('web/src/pages/Pipeline.jsx');
const distDir = path.join(REPO, 'web/dist/assets');
const distJs = fs.readdirSync(distDir).filter(f => /^index-.*\.js$/.test(f)).map(f => fs.readFileSync(path.join(distDir, f), 'utf8')).join('\n');

const checks = {
  tracker_concurrency_default_2: /f\.deepReadConcurrency\s*\?\?\s*2/.test(tracker) && !/f\.deepReadConcurrency\s*\?\?\s*8/.test(tracker),
  pipeline_scope_wording: pipeline.includes('默认只捞取「AI 攻克开放难题」与「事件台账材料」') && pipeline.includes('仅当「自动精读范围」设为全部时才轮到'),
  readme_rescore_button_name: readme.includes('「重评等级与 AI 署名」按钮') && !readme.includes('「启发式评定突破等级」按钮'),
  readme_hub_tab_not_first: readme.includes('追踪页「🎯 AI 攻克开放难题」标签') && !readme.includes('追踪页第一个标签「🎯 AI 攻克开放难题」'),
  readme_verify_any_mode: readme.includes('无论当前路由模式都生成一个联网检索任务') && !readme.includes('模型模式没有联网能力，只能手工编辑'),
  dist_has_updated_copy: distJs.includes('默认只捞取') && /deepReadConcurrency\s*\?\?\s*2/.test(distJs) && !/deepReadConcurrency\s*\?\?\s*8/.test(distJs),
};
const pass = Object.values(checks).every(Boolean);
const out = { generated_at: new Date().toISOString(), pass, checks, dist_files: fs.readdirSync(distDir) };
const outDir = process.env.PF_OUT_DIR || path.join(REPO, 'tests', 'out');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'r2-copy.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(pass ? 0 : 1);
