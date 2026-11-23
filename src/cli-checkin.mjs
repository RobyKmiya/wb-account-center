#!/usr/bin/env node
/**
 * 命令行签到入口（适合 Windows 计划任务 / 开机启动）
 *
 *   node src/cli-checkin.mjs            只签今天还没签的账号
 *   node src/cli-checkin.mjs --force    无视当天记录，全部重跑
 *   node src/cli-checkin.mjs --status   只查看今天各账号状态
 */
import * as acc from './accounts.mjs';
import { loadState, todayRecords, runAllNow, LABELS } from './checkin.mjs';

const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const STATUS_ONLY = args.includes('--status');

async function main() {
  await loadState();

  const snaps = (await acc.listSnapshots()).filter((s) => !s.isBackup);
  if (!snaps.length) {
    console.log('没有可签到的账号（备份账号不参与）');
    return 1;
  }

  const recs = todayRecords();

  if (STATUS_ONLY) {
    console.log(`日期：${new Date().toLocaleDateString('zh-CN')}`);
    for (const s of snaps) {
      const r = recs[s.name];
      console.log(
        `  ${s.name.padEnd(10)} ${s.nickname || s.uid.slice(0, 8) || '-'}  ${
          r ? `${LABELS[r.status] || r.status}  ${new Date(r.at).toLocaleTimeString('zh-CN', { hour12: false })}` : '未签到'
        }`
      );
    }
    return 0;
  }

  const pending = FORCE
    ? snaps.map((s) => s.name)
    : snaps
        .filter((s) => !(recs[s.name] && ['success', 'already'].includes(recs[s.name].status)))
        .map((s) => s.name);

  if (!pending.length) {
    console.log('今天所有账号都已签到，无需重复执行（--force 可强制重跑）');
    return 0;
  }

  console.log(`准备签到：${pending.join('、')}`);
  const results = await runAllNow({ names: pending, restore: true, onLog: (l) => console.log(l) });

  const ok = Object.values(results).every((s) => s === 'success' || s === 'already');
  console.log('\n===== 汇总 =====');
  for (const [name, status] of Object.entries(results)) {
    console.log(`  ${name}: ${LABELS[status] || status}`);
  }
  return ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code || 0))
  .catch((e) => {
    console.error('签到失败：', e.message);
    process.exit(1);
  });
