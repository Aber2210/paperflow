// 每日调度到期时刻计算（纯函数）：time 为 "HH:MM"（24 小时制），非法值回退 09:00。
// 此前 tick 内联 `due.setHours(hh || 9, mm || 0, ...)` 会把 00 点（如 "00:30"）改写成 09 点（台账 BL-46）。
export function scheduleDue(time, now = new Date()) {
  const raw = String(time ?? '').trim() || '09:00';
  const [h = '', m = ''] = raw.split(':');
  const hhRaw = /^\d+$/.test(h) ? Number(h) : NaN;
  const mmRaw = /^\d+$/.test(m) ? Number(m) : NaN;
  const hh = Number.isFinite(hhRaw) && hhRaw >= 0 && hhRaw <= 23 ? hhRaw : 9;
  const mm = Number.isFinite(mmRaw) && mmRaw >= 0 && mmRaw <= 59 ? mmRaw : 0;
  const due = new Date(now);
  due.setHours(hh, mm, 0, 0);
  return due;
}
