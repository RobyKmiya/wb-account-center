/**
 * WAC · 快照引擎测试（不碰真实的 WorkBuddy / Today）
 *
 * 用一个临时目录模拟一个应用，验证：捕获 → 切号 → 切回 → 删除 → 坏快照回滚。
 * 跑：node test/t-apps.mjs
 */
import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.WAC_SKIP_RUNNING_CHECK = '1';

const { listAccounts, capture, switchTo, removeAccount, identityOfDir, isActive } = await import(
  '../src/apps/snapshot.mjs'
);

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wac-test-'));
const dataDir = path.join(root, 'AppData');
const vaultDir = path.join(root, 'vault');
const extraFile = path.join(root, 'outside', 'daemon.info');

const app = {
  id: 'demo',
  name: 'Demo',
  exe: path.join(root, 'Demo.exe'),
  dataDir,
  vaultDir,
  processes: [],
  extraFiles: [extraFile],
  snapPaths: ['creds.head', 'Network/Cookies', 'Local Storage/leveldb'],
  excludes: [],
  identity: { kind: 'fingerprint', file: 'creds.head' },
  capabilities: { switch: true },
};

let pass = 0;
const ok = (name) => {
  pass++;
  console.log(`  ✓ ${name}`);
};

async function writeState(tag) {
  await fsp.mkdir(path.join(dataDir, 'Network'), { recursive: true });
  await fsp.mkdir(path.join(dataDir, 'Local Storage', 'leveldb'), { recursive: true });
  await fsp.mkdir(path.dirname(extraFile), { recursive: true });
  await fsp.writeFile(path.join(dataDir, 'creds.head'), `head-of-${tag}`);
  await fsp.writeFile(path.join(dataDir, 'Network', 'Cookies'), `cookies-of-${tag}`);
  await fsp.writeFile(path.join(dataDir, 'Local Storage', 'leveldb', '000003.log'), `ls-of-${tag}`);
  await fsp.writeFile(extraFile, `daemon-of-${tag}`);
}

async function readState() {
  const read = async (p) => (await fsp.readFile(p, 'utf8')).trim();
  return {
    head: await read(path.join(dataDir, 'creds.head')),
    cookies: await read(path.join(dataDir, 'Network', 'Cookies')),
    ls: await read(path.join(dataDir, 'Local Storage', 'leveldb', '000003.log')),
    daemon: await read(extraFile),
  };
}

console.log('WAC 快照引擎测试');
console.log('  临时目录：' + root);

try {
  // 1. 捕获 A
  await writeState('A');
  const metaA = await capture(app, 'A');
  assert.ok(fs.existsSync(path.join(vaultDir, 'A.tgz')), '应生成 A.tgz');
  assert.ok(fs.existsSync(path.join(vaultDir, 'A.auth')), '附加文件应旁挂为 A.auth');
  assert.ok(metaA.fingerprint && metaA.fingerprint.length === 12, '应算出 12 位指纹');
  ok('捕获 A（含指纹与旁挂文件）');

  // 2. 擦掉缓存目录不参与打包，也不该自带缓存
  await fsp.mkdir(path.join(dataDir, 'GPUCache'), { recursive: true });
  await fsp.writeFile(path.join(dataDir, 'GPUCache', 'data_0'), 'cache');

  // 3. 换成 B 并捕获
  await writeState('B');
  const metaB = await capture(app, 'B');
  assert.notStrictEqual(metaA.fingerprint, metaB.fingerprint, 'A/B 指纹必须不同');
  ok('捕获 B（指纹与 A 不同）');

  // 4. 切回 A
  const nowB = await readState();
  assert.strictEqual(nowB.head, 'head-of-B');
  const r1 = await switchTo(app, 'A');
  const backA = await readState();
  assert.strictEqual(backA.head, 'head-of-A', 'creds.head 应回到 A');
  assert.strictEqual(backA.cookies, 'cookies-of-A', 'Cookies 应回到 A');
  assert.strictEqual(backA.ls, 'ls-of-A', 'Local Storage 应回到 A');
  assert.strictEqual(backA.daemon, 'daemon-of-A', 'dataDir 之外的 daemon 文件必须一起切');
  assert.strictEqual(r1.ok, true);
  ok('切到 A：三个数据路径 + 外在 daemon 文件全部回滚正确');

  // 5. 切前备份 _prev 存在
  assert.ok(fs.existsSync(path.join(vaultDir, '_prev.tgz')), '切号前应生成 _prev');
  assert.ok(fs.existsSync(path.join(vaultDir, '_prev.auth')), '_prev 也应带旁挂文件');
  ok('切号前自动备份 _prev（含旁挂）');

  // 6. 切到 B
  await switchTo(app, 'B');
  const backB = await readState();
  assert.strictEqual(backB.head, 'head-of-B');
  assert.strictEqual(backB.daemon, 'daemon-of-B');
  ok('切到 B 正确');

  // 7. 列表与 active 标记
  const list = await listAccounts(app);
  assert.deepStrictEqual(list.map((x) => x.name).sort(), ['A', 'B']);
  assert.strictEqual(await isActive(app, 'B'), true, 'B 应该被标为当前');
  assert.strictEqual(await isActive(app, 'A'), false, 'A 不该被标为当前');
  ok('账号列表不包含 _prev，且能认出当前账号');

  // 8. 删除 A（进回收区，不是直接抹掉）
  const del = await removeAccount(app, 'A');
  assert.ok(!fs.existsSync(path.join(vaultDir, 'A.tgz')), 'A 应被移走');
  assert.ok(fs.existsSync(del.trash), '回收区应存在');
  const list2 = await listAccounts(app);
  assert.deepStrictEqual(list2.map((x) => x.name), ['B']);
  ok('删除 A 进回收区，可找回');

  // 9. 坏快照必须回滚，不能把现状弄没
  await fsp.writeFile(path.join(vaultDir, 'broken.tgz'), 'not a tgz');
  const before = await readState();
  let threw = false;
  try {
    await switchTo(app, 'broken');
  } catch {
    threw = true;
  }
  assert.ok(threw, '坏快照应该抛错');
  const after = await readState();
  assert.deepStrictEqual(after, before, '失败后现状必须原样保留');
  ok('坏快照自动回滚，现状无损');

  // 10. 身份读取
  const id = await identityOfDir(app, dataDir);
  assert.ok(id.fingerprint && id.fingerprint.length === 12);
  ok('指纹识别可用');

  console.log(`\n全部通过：${pass} 项`);
  process.exitCode = 0;
} catch (e) {
  console.error('\n✖ 测试失败：' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  // 保留现场方便排查；只清成功的情况
  if (!process.exitCode) await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
}
