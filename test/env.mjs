// 单测环境隔离（台账 BL-34 A-2/T-1/T-2）：必须在所有被测模块（tex/pdf/providers→http→db 等）导入之前求值。
// db.mjs 在模块顶层就会 mkdir + 打开 SQLite；不隔离的话 `npm test` 会创建/写入仓库内的 paperflow/data。
// 因此在 unit.test.mjs 中把本文件作为第一条 import，确保 ESM 按声明顺序求值：本文件先设置环境变量，db.mjs 再读取。
import os from 'node:os';
import path from 'node:path';

const base = path.join(os.tmpdir(), 'paperflow-test-' + process.pid);
process.env.PAPERFLOW_DATA = path.join(base, 'data');
process.env.PAPERFLOW_TMP = path.join(base, 'tmp');

export const TEST_TMP_BASE = base;
