// 备份 worker：在独立进程执行 VACUUM INTO + 压缩 + 写盘，主服务进程只负责流式回传自盘文件。
// 用法：node server/export/backup-worker.mjs <输出zip路径>
import { backupToFile } from './backup.mjs';

const out = process.argv[2];
if (!out) { console.error('缺少输出路径参数'); process.exit(2); }
try {
  backupToFile(out);
  process.exit(0);
} catch (e) {
  console.error(e?.stack || String(e));
  process.exit(1);
}
