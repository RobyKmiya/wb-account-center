#!/usr/bin/env node
/**
 * 手动抓一次账号额度（余额 / 积分 / 到期时间）
 *
 * 前置：目标账号已在 WorkBuddy 登录，且客户端以 --remote-debugging-port=<port> 启动。
 * 用法：node scripts/credits-probe.mjs --port 9222 --name 2566
 *
 * 不打印 cookie / token，只输出聚合结果。
 */
import { captureFromCdp } from '../src/credits.mjs';

const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]) || 9222;
const name = args[args.indexOf('--name') + 1] || 'current';
const log = (s) => console.log(s);

if (args.includes('--help')) {
  console.log('用法: node scripts/credits-probe.mjs --port <调试端口> --name <账号名>');
  process.exit(0);
}

try {
  const info = await captureFromCdp(port, name, log);
  console.log(JSON.stringify(info, null, 2));
  process.exit(0);
} catch (e) {
  console.error(`✗ 抓取失败：${e.message}`);
  console.error(`  请确认客户端以 --remote-debugging-port=${port} 启动，并已完成登录。`);
  process.exit(1);
}
