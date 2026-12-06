/**
 * 把 src/server.mjs 打成一个 CJS bundle。
 *
 * 为什么要单独的脚本：单文件 exe 里没有 package.json，版本号只能在构建时
 * 编进去。写在命令行里要过 PowerShell / bash 两层引号，极容易出错；
 * 放这里就是一行 define，CI 和本地跑出来的东西完全一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });

await build({
  entryPoints: [path.join(root, 'src', 'server.mjs')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: path.join(root, 'dist', 'server.bundle.cjs'),
  define: { __WBAC_VERSION__: JSON.stringify(pkg.version) },
  logLevel: 'info',
});

console.log(`[build] bundled version ${pkg.version} -> dist/server.bundle.cjs`);
