# WAC · 账号切换中心

> 本机运行的多账号管理面板：**一键切换 WorkBuddy 登录账号** + **一键批量每日签到**。

不修改客户端、不读取登录凭据，所有数据只留在本机。

## v2.1.0：桌面版（独立 exe + 独立窗口）

不再依赖浏览器开标签页。`desktop/` 是个 Electron 壳，把同一个本地服务和同一份账号库装进一个窗口里：

- 双击 `WAC.exe` 直接出窗口，没有地址栏、没有标签页，任务栏一个图标
- 资源在 app.asar（只读），用户数据在 `%APPDATA%\WAC\data`，两边分开
- 5301 已有人在跑（比如老版 exe）就直接连上去，不抢端口
- 窗口位置、大小会记住

**界面同步重做**：左侧应用栏 + 右侧账号区 + 状态屏（动作记录 / 应用说明 / 快捷键），深浅色跟随系统，空状态会告诉你怎么一步步开始，账号头像按名字上色、取尾 4 位。

构建：`.github/workflows/build-desktop.yml`，推 `v*` 标签自动出 `WAC-<版本>.exe`（portable 单文件）。

---
## v2.0.0：从「WorkBuddy 面板」变成「多应用账号切换中心」

| 能力 | 说明 |
| --- | --- |
| 多应用注册表 | 一个应用 = 一段描述（exe / 数据目录 / 身份路径 / 进程名）；加应用不用改引擎 |
| Today 账号切换 | 捕获 / 切号 / 删除；凭据双槽 + Cookies + Local Storage 整体换 |
| 统一中心页 | `/` 就是中心：每个应用一张卡，账号行带「当前」徒章，切号/删除/退出均二次确认 |
| 老快照自动认身份 | 没有 meta 的旧快照会从 tgz 里补认 uid/昵称，不再显示一片空白 |
| 引擎自测 | `node test/t-apps.mjs`，9 项：捕获 / 切号 / 回滚 / 删除 / 坏快照 |
| 向后兼容 | 原 `/api/*` 接口与 WorkBuddy 功能一行未改；完整面板在 `/workbuddy.html` |

设计说明：[`docs/WAC-方案-2026-12-06.md`](docs/WAC-方案-2026-12-06.md)

---

## WorkBuddy 面板（原功能，入口现在在 `/workbuddy.html`）

![界面预览](docs/preview.png)

---

## ✨ 功能

| 功能 | 说明 |
| --- | --- |
| 账号快照 | 完整保存登录态（含身份文件、Cookie、插件状态等 11 个路径） |
| 一键切换 | 退出客户端 → 恢复快照 → 启动，切换后真正换号 |
| 批量签到 | 自动遍历所有账号，逐个「切号 → 带调试端口启动 → 点击签到」 |
| 积分余额 | 签到后从客户端左下角头像面板读取「积分余额」（如 1,762.85），与额度分开记录 |
| 每日账本 | 按账号、按天记录余额与较前一日的变化，面板「账本」页可查 |
| 备份保护 | 每次切换前自动完整备份为 `_prev`，误切可恢复 |
| 今日状态 | 每个账号今日是否已签、最后执行时间 |
| 历史记录 | 按天保留最近 60 天签到结果 |
| 一键启停 | 面板内直接启动 / 退出客户端 |
| 深浅主题 | 跟随系统，也可手动切换 |

---

## 🔍 原理

### 1. 账号切换

WorkBuddy 的「当前登录是谁」并不只存在 `app/session` 里，还分散在：

```
storage/skeleton/account-snapshot.json   ← 当前 uid / 昵称
plugin-account-state/                    ← 插件与账号绑定状态
keyblob / login-device-nonce             ← 设备密钥与登录随机数
edge-sync-mapping-v4.db*                 ← 账号同步映射
settings.json / app/users                ← 用户级配置
app/session + local_storage              ← 网页会话与本地存储
```

只备份前两项会导致「切完又被旧身份拉回去」。本项目把以上路径**整体打包、整体恢复**，并在恢复前先把当前状态移到回收区，失败自动回滚。

### 2. 每日签到

签到通过 Electron 的 **DevTools 协议（CDP）** 连接正在运行的客户端，在页面上下文里按文本定位「立即领取」并点击，不调用任何私有接口、不读取凭据。

因此多账号签到只能**串行**：

```
退出客户端 → 切换账号 A → 带 --remote-debugging-port 启动 → 签到 → 退出
          → 切换账号 B → … → 全部完成后恢复到原账号
```

签到器（`scripts/signin.mjs`）既是命令行脚本，也是可被 `src/checkin.mjs` 直接 `import` 的模块；面板里跑的是**同进程调用**，这样 exe 打包后不依赖磁盘上的 .mjs 文件，也让「停止」能真正打断它（子进程只能被 kill，收不到清理机会）。

---

## 🚀 快速开始

### 环境要求

- Windows 10 / 11
- Node.js **22+**（需要内置 `fetch` 与 `WebSocket`）
- 已安装 WorkBuddy 客户端

### 安装

```bash
git clone https://github.com/RobyKmiya/wb-account-center.git
cd wb-account-center
cp config.example.json config.json
```

编辑 `config.json`，把 `workbuddy.exe` 改成你本机的客户端路径：

```json
{
  "workbuddy": {
    "exe": "D:\\Workbuddy\\WorkBuddy.exe"
  }
}
```

### 启动

桌面增加了带自定义图标的快捷方式 **`WorkBuddy Account Center.lnk`**（指向原来的 `WorkBuddy-Account-Center.cmd`，图标在 `assets/wb-account-center.ico`）。Windows 不允许给 `.cmd` 文件本身单独设图标，所以用快捷方式承载；原 `.cmd` 保持幂等启动逻辑不变。图标可用 `python scripts/make-icon.py` 重新生成。

也可直接从 GitHub Releases 下载单文件 **`WbAccountCenter.exe`**（内嵌面板页面与图标，无需安装 Node）。双击即启动面板并打开浏览器；账本、配置和日志会写在 exe 同级的 `data/`，账号快照仍用 `~/.workbuddy-accounts`。

本地源码方式推荐双击 **`start-hidden.vbs`**：无窗口后台运行，且进程独立于 WorkBuddy，切换账号时不会被一起关掉。

也可以：

```bash
npm start          # 前台运行，能看到日志
```

或双击 `start.cmd`（带控制台窗口）。浏览器会自动打开 `http://localhost:5301`。

### 开机自启（可选）

双击 `install-autostart.cmd`，会在「启动」文件夹放一个静默启动项；卸载加 `--remove`：

```bat
install-autostart.cmd --remove
```

---

## 📖 使用流程

### 捕获两个账号

1. 登录账号 A → **完全退出** WorkBuddy（托盘右键退出）
2. 面板点「捕获当前账号」，命名 `A`
3. 启动客户端，**完整退出登录**，再登录账号 B
4. 完全退出后，再捕获为 `B`

> ⚠️ 两个快照的 UID 必须不同。面板会在卡片上显示 UID；如果两个快照 UID 一样，说明登录态没换成功，需要重新登录捕获。

### 切换账号

在卡片上点「切换」即可。它会自动完成：退出客户端 → 恢复快照 → 写入 daemon 登录态 → 询问是否启动。

> 源码模式下这一动作由独立的 `scripts/action-worker.mjs` 执行，面板只负责派发任务：即使退出客户端时面板服务被连带关掉，切号仍会继续，并自动把面板拉回来。单文件 exe 里没有这个脚本文件（SEA 只带一个 bundle），所以改成在面板进程内直接执行——exe 本身就是独立进程，不依附 WorkBuddy 的进程树，效果一样。

### 批量签到

点「一键签到全部」。备份账号（`_prev` 等以 `_` 开头的快照）会自动跳过。

> 签到期间客户端会反复重启，请勿手动操作。结束后默认恢复到开始前的账号。

**随时可停**：右下角浮窗（「签到」页也有一个）里的「停止」会立刻中断当前账号——正在等待端口、等待渲染、CDP 点击都会被立即打断，后面的账号记为「已跳过」，然后照常把账号恢复回原账号。连按第二次「停止」（浮窗按钮此时变成「跳过恢复」）会连恢复也跳过，立刻停在当前账号。

> 客户端检测到新版本时会弹「新版本 x.y.z / 重启更新」的横幅。签到脚本会把整块更新提示排除在选择范围之外，**绝不会点它**，只会在日志里记一句「检测到客户端更新提示，已忽略」。更新与否完全由你自己决定。

### 积分余额与每日账本

每次签到（或点「刷新余额」）时，脚本会在客户端已带目标账号登录态的窗口里，用 CDP 真实鼠标点击左下角头像，等 `.user-menu-popover` 里「积分余额」那一格从「加载中」变成数字后读出来，然后：

> 5.11.x 的左下角弹层是 **用户菜单**（`button.user-menu-trigger` → `.user-menu-popover` → `.user-menu-billing-cell*`）；设置页里那块才是 `office-shell__account-trigger` + `.account-panel__credits-number`。两套都支持，按页面上实际出现的那个走。余额接口只在「打开菜单」时请求，所以别指望重载页面能抓到。

- 写入 `data/credits-state.json`：`points` / `pointsRaw` / `pointsSource`，与原有的额度、到期时间并存；
- 写入 `data/credits-ledger.json`：按 `日期 → 账号` 记一笔，包含当日首次余额、最新余额、较前一日变化、剩余额度与抓取时间；同一天重复抓取只更新当天那条；最多保留 60 天。

面板「账本」页按日期倒序展示每个账号的余额与增减（增加红色、减少绿色）。手动刷新可传端口与账号名（不传就自动找活着的调试端口 + 当前登录账号）：

```bash
curl -s -X POST http://127.0.0.1:5301/api/credits/refresh \
  -H "Content-Type: application/json" -d '{"port":9403,"name":"2566"}'
```

> 积分余额来自界面文本，不是账单接口；不读取、不保存 cookie / token。面板类名（`office-shell__account-trigger` / `account-panel__credits-number`）比中文文案稳定，改版时优先改这两个选择器。
>
> 客户端**没带调试端口**时（比如你正常双击启动），「刷新余额」会提示并 offer 走「抓取全部余额」：逐账号退出 → 切换 → 带端口启动 → 只读余额（不签到）→ 结束后恢复原账号，约 40 秒/账号。中途同样可以点「停止」。

---

## ⚙️ 配置

复制 `config.example.json` 为 `config.json`：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `workbuddy.exe` | `D:\Workbuddy\WorkBuddy.exe` | 客户端可执行文件 |
| `workbuddy.dataDir` | `~/.workbuddy` | 客户端数据目录 |
| `workbuddy.vaultDir` | `~/.workbuddy-accounts` | 快照存放目录 |
| `server.port` | `5301` | 面板端口（仅监听 127.0.0.1） |
| `checkin.debugPort` | `9222` | CDP 调试端口的兜底值（默认不直接用） |
| `checkin.dynamicPort` | `true` | 每次拉起客户端都挑一个空闲端口，避免固定端口被上一次的残留套接字占住 |
| `checkin.renderWaitMs` | `14000` | 启动后等待页面渲染的时间（实测冷启动 12~14 秒才可交互） |
| `checkin.portWaitMs` | `120000` | 等待调试端口+页面就绪的上限 |
| `checkin.attempts` | `2` | 单个账号失败（端口/页面没起来、结果未确认）时自动重试的总次数 |
| `checkin.restoreAfterRun` | `true` | 批量签到后是否恢复原账号 |

也支持环境变量覆盖：`WB_EXE`、`WBAC_PORT`、`WBAC_VAULT`、`WBAC_CONFIG`。

---

## ⏰ 每日自动签到

用 Windows 计划任务，每天 09:00 自动执行（无需打开面板）：

```bat
schtasks /Create /TN "WorkBuddy每日签到" ^
  /TR "\"C:\Program Files\nodejs\node.exe\" \"C:\path\to\wb-account-center\src\cli-checkin.mjs\"" ^
  /SC DAILY /ST 09:00 /F
```

命令行用法：

```bash
npm run checkin          # 只签今天还没签的账号
npm run checkin -- --force   # 强制全部重签
npm run checkin:status   # 查看今日状态
```

---

## 🔒 隐私与安全

- 账号快照只保存在本机 `~/.workbuddy-accounts`，**不会上传任何服务器**。
- 签到只通过客户端自身的调试协议点击页面，**不读取、不复制登录凭据**。
- 面板只监听 `127.0.0.1`，局域网其他设备无法访问。
- 仓库已通过 `.gitignore` 排除 `data/`、`config.json`、`*.tgz`，**不要把这些提交到 GitHub**。

---

## 🧩 常见问题

**签到全是「待确认」，日志里每个账号都有一句 `签到脚本启动失败：spawn …WbAccountCenter.exe ENOENT`？**
v1.1.3 的单文件 exe 会把签到当成子进程、去拉起磁盘上的 `scripts/signin.mjs`——但 SEA 里根本没这个文件（cwd 也不存在），于是「切号成功、页面也起来了，签到却一步没跑」。
v1.1.4 起改为同进程调用 `signIn()`，不再 spawn，这类失败整类消失。

**签到中途想停？**
右下角浮窗（「签到」页也有）的「停止」立刻中断当前账号，剩下的记为「已跳过」，然后恢复原账号；再按一次（按钮变成「跳过恢复」）连恢复都跳过。

**更新的横幅会不会被签到点到？**
不会。「新版本 x.y.z / 重启更新」整块被排除在元素选择之外，日志里只会记一句「检测到客户端更新提示，已忽略」。要不要更新完全由你决定，本项目不碰。

**切换后还是同一个账号？**
两个快照的 UID 相同。必须「完整退出登录 → 重新登录」后再捕获，仅关闭窗口不算。

**「启动客户端」只打开了文件夹？**
旧版本用 `explorer.exe` 传正斜杠路径会被当文件夹；本项目已改用 `Start-Process` 直接拉起 exe。

**切换时提示 `Failed to fetch`？**
面板服务跟着 WorkBuddy 一起被关掉了（常见于用命令行/终端启动面板）。现在：
1. 切换已改为独立工作进程执行，即使面板被关也会继续切完并把面板拉回来；
2. 推荐改用 `start-hidden.vbs` 后台启动，面板进程不再依附于 WorkBuddy；
3. 如果页面已经断开，重新双击 `start-hidden.vbs`，刷新页面即可。

**签到提示端口未就绪 / 单实例锁？**
客户端已在运行且没带调试端口。先完全退出，再让脚本带端口启动。

**前几个账号失败，后面成功？**
先看 `~/.workbuddy/logs/update/update-*.log` 里有没有
`[early-silent-startup-update] ready update restored before window, quitting to install`。
有的话就是自动更新劫持：客户端在开窗前就退出装更新，调试端口能应答但页面从未创建，签到必然连不上。
同时 `logs/installer.log` 常伴有一句
`ERROR process still running after silent taskkill; aborting silent install (Issue #162127)`——
被强制结束的客户端留下了结束不掉的残留壳，安装器就拒绝安装，于是这个更新会一直「准备好」、下次启动再劫持一次。
处理：重启一次机器清掉残留壳，手动跑一遍 `%TEMP%\workbuddy-update-*\` 里的安装包；连续两次安装失败后客户端会自己熔断冷却（`~/.workbuddy/app/win-install-failure.json`），期间不再自杀式更新。
当前版本另有兜底：每次拉起换空闲端口、按「有没有页面」而不只是「端口通不通」判断就绪、失败自动重试一次。

**每个账号都报「无法完全退出 WorkBuddy」？**
任务管理器里可能有一个没有路径、没有命令行、结束不掉的 `WorkBuddy.exe` 残留进程（系统没回收的壳）。它不代表客户端在运行。当前版本会自动识别并忽略这类进程，切号不再被它卡住；如果仍失败，先看日志里有没有「忽略 N 个无法结束的残留进程」这一行。

**端口 5301 被占用？**
面板会自动重试监听；持续失败说明被其他程序占用，改 `config.json` 里的 `server.port`。

**签到成功但页面显示未确认？**
页面提示可能是短暂 toast。脚本会在「立即领取」按钮消失时也判定成功；以历史记录里的「已签到」为准。

---

## 📁 目录结构

```
wb-account-center/
├─ src/
│  ├─ server.mjs        HTTP 服务与 API
│  ├─ accounts.mjs      快照 / 切换 / 身份读取
│  ├─ checkin.mjs       多账号签到编排
│  ├─ cli-checkin.mjs   命令行入口（计划任务）
│  ├─ credits.mjs       额度抓取 + 头像面板积分余额 + 每日账本
│  └─ paths.mjs         配置与路径
├─ scripts/
│  ├─ signin.mjs            CDP 签到脚本
│  ├─ action-worker.mjs     独立的切号/捕获/退出工作进程
│  ├─ credits-probe.mjs     手动抓一次额度/余额
│  ├─ make-icon.py          生成 ICO / PNG 图标
│  ├─ make-shortcut.py      生成带图标的桌面快捷方式
│  └─ install-autostart.mjs 开机自启安装器
├─ public/
│  ├─ index.html
│  ├─ styles.css
│  ├─ app.js
│  ├─ icon.svg / icon.png   面板图标
├─ assets/
│  └─ wb-account-center.ico 桌面快捷方式图标
├─ start-hidden.vbs     后台静默启动（推荐）
├─ start.cmd            Windows 一键启动（带控制台）
├─ install-autostart.cmd 安装开机自启
├─ config.example.json
└─ package.json
```

---

## ⚠️ 免责声明

本项目为个人效率工具，与 WorkBuddy 官方无关。请遵守软件服务条款，仅用于自己拥有合法使用权的账号。因使用不当造成的账号风险由使用者自行承担。

## 📄 License

[MIT](LICENSE)
