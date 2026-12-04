/**
 * 给 SEA 生成的 exe 换上项目图标（纯 JS，不依赖 Windows 工具）。
 * 用法：node scripts/set-exe-icon.mjs <exe> <icon.ico>
 */
import fs from 'node:fs';
import * as ResEdit from 'resedit';

const [exePath, icoPath] = process.argv.slice(2);
if (!exePath || !icoPath) {
  console.error('用法: node scripts/set-exe-icon.mjs <exe> <icon.ico>');
  process.exit(1);
}

// node.exe 带官方 Authenticode 签名；改资源后签名必然失效，这里明确忽略原签名。
const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);

const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const iconGroupId = groups[0]?.id ?? 1;
const langs = groups[0]?.langs ?? [1033];
const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));

ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
  res.entries,
  iconGroupId,
  langs[0],
  iconFile.icons.map((item) => item.data)
);

const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
if (viList[0]) {
  viList[0].setStringValues(
    { lang: 1033, codepage: 1200 },
    {
      FileDescription: 'WorkBuddy Account Center',
      ProductName: 'WorkBuddy Account Center',
    }
  );
  viList[0].outputToResourceEntries(res.entries);
}

res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));
console.log(`图标已写入 ${exePath}（icon group ${iconGroupId}, lang ${langs[0]}）`);
