#!/usr/bin/env node
/**
 * 安装/卸载开机自启：在「启动」文件夹放一个 VBS，登录时静默拉起面板。
 * 用法：node scripts/install-autostart.mjs [--remove]
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/paths.mjs';

const startupDir = path.join(
  process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming'),
  'Microsoft',
  'Windows',
  'Start Menu',
  'Programs',
  'Startup'
);
const target = path.join(startupDir, 'wb-account-center.vbs');

if (process.argv.includes('--remove')) {
  if (fs.existsSync(target)) {
    fs.unlinkSync(target);
    console.log(`已移除开机自启：${target}`);
  } else {
    console.log('没有找到开机自启项');
  }
  process.exit(0);
}

fs.mkdirSync(startupDir, { recursive: true });
const hidden = path.join(ROOT, 'start-hidden.vbs');
const vbs = [
  'Set sh = CreateObject("WScript.Shell")',
  `sh.Run "wscript.exe ""${hidden}""", 0, False`,
  '',
].join('\r\n');

fs.writeFileSync(target, vbs, 'utf8');
console.log(`已安装开机自启：${target}`);
console.log(`它会在登录时静默启动：${hidden}`);
