# dsh-desktop 升级官方最新代码（0.1.1-rc.2 → 0.2.3-alpha.4）

## 背景与结论（2026-12-11）

| 项 | 结论 |
| --- | --- |
| mac 打包版是否可用 | **可用**。现有 `release/DeepSeek Harness-0.1.4-arm64.dmg`（2026-10-09）在本机 arm64 上经 `open` 启动成功，日志：`spawn dsh 0.1.1-rc.2` → `server ready` → `mini window warmup ready` |
| 用户确认 | 「能打开没问题，同步下官方仓库的代码」 |
| 官方分支口径 | upstream = `deepseek-ai/deepseek-harness`（官方 monorepo，master = `da0d984`，版本 0.2.3-alpha.4，含 `apps/desktop` TS 实现）。与本仓库无共同历史，**不做字面 git merge**；按用户选择：升级内置 `@deepseek-ai/dsh` 到官方最新并对齐壳代码 |

## npm 版本事实

| 通道 | 版本 |
| --- | --- |
| `@deepseek-ai/dsh` dist-tag `latest` | 0.2.2-rc.5（与 /Applications 已装官方 app 一致） |
| `@deepseek-ai/dsh` dist-tag `alpha` | 0.2.3-alpha.4（= upstream master HEAD） |
| 当前仓库内置 | 0.1.1-rc.2 |

## 计划

1. 提交工作区既有 runtime 目录化改动，作为升级基线
2. package.json 依赖全部对齐 0.2.3-alpha.4（含 18 个显式 @deepseek-ai/dsh-* peer 声明）
3. `npm install --force`（cache 改到仓库内，规避 ~/.npm 沙箱 EPERM）
4. 重建 runtime，跑 smoke / 打包 arm64 dir
5. 启动打包产物验证：dsh 版本、server ready、主窗加载
6. 适配 0.2.x 变化（CLI 参数、Web UI data-slot、profile 兼容）
7. 更新 README、提交

## 进度

- [x] 排查 mac 打包版现状（可启动）
- [x] 确认官方分支口径与目标版本

## 关键发现（实测）

| 现象 | 根因 | 处置 |
| --- | --- | --- |
| `dsh web` 启动即失败 `Unsupported/no-context` | `node-addon-require-builtin@0.1.10` 按 Electron+V8 指纹白名单校验，只认 43.0.0 / 44.0.0 / 44.7.0 / 44.11.5 / 45.0.0-alpha.6；仓库原 Electron 43.4.0 不在名单 | Electron 升到 **44.7.0**（与官方 /Applications 0.2.2-rc.5 一致），Electron 包内 Node 24.21.0 |
| 直接 `GET /` 返回 **401** | 0.2.x 起 web 根路径要 launch token 换 `dsh-auth-*` 签名 cookie；启动行变为 `dsh web: http://127.0.0.1:PORT/?token=…` | main.js 解析 stdout 该行，主窗/迷你窗/外部浏览器都先走 token URL；LAN 反代注入上游 cookie 并剥掉上游 set-cookie |
| 旧 0.1.1 profile 直接启动 | dsh 0.2.x 自带插件版本门闸：`dsh-claude-move@0.3.0` 因要求 `<0.2.0` 被 skip 并打印豁免命令，服务仍正常起 | 暂不自动放宽；用户需要时用插件管理器的 allow-version |
| Web UI 右栏 | `data-slot="details"` → `data-slot="rightbar"`（sidebar 不变，frame 仍是 `*_frame` grid） | MINI_CSS 同时覆盖 rightbar/details |
| 侧栏红绿灯避让 | 0.2.3 侧栏仍是 `.hHd-Xa_root`（与 0.1.1 同哈希），但不可跨版本依赖 | 增加 `[data-slot="sidebar"] > :first-child` 结构选择器兜底 |
| 冒烟脚本 | 硬编码 rc.2 版本断言；spawn 未隔离 `DSH_HOME`（继承会话的 ~/.dsh 只读失败）；`/tmp/mkt` 夹具缺失算失败 | 断言改“声明合法且与已装一致”；显式 `DSH_HOME` 隔离；夹具缺失降级为跳过 |

## 变更文件

- `package.json`：version 0.1.4 → **0.2.0**；`@deepseek-ai/dsh` → 0.2.3-alpha.4；删除 18 个已由 dsh 自身 dependencies 传递的旧 `dsh-*` 声明；`cordis-plugin-group` → 1.2.0-alpha.3；`node-addon-require-builtin-*` → 0.1.10（补 arm64）；electron → 44.7.0
- `main.js`：launch token 入口 URL 解析与使用、日志脱敏 token、LAN 代理上游 cookie 注入/剥离、MINI_CSS/红绿灯 CSS 适配 0.2.x
- `scripts/smoke.cjs`：token 换 cookie 的 fetch、DSH_HOME 隔离、rightbar slot、版本断言
- `README.md` / `README.zh-CN.md`：0.2.x 维护提示与 Electron 版本约束

## 验证证据（2026-12-11）

| 层次 | 证据 | 结果 |
| --- | --- | --- |
| L1 冒烟 | `electron --no-sandbox scripts/smoke.cjs` | **76/76 通过**（含 dsh 0.2.3 服务 200、SPA 骨架、sidebar/rightbar slot、MINI_CSS 压平、runtime digest、pnpm 垫片） |
| L1 原生模块 | `node scripts/verify-native.mjs`（arm64 目录） | **全部存在**：sharp/koffi/node-pty/require-builtin + runtime 齐全 + 版本对齐 |
| L1 打包 | `electron-builder --mac --arm64 --x64` | dmg/zip 均产出（见 release/） |
| L2 打包产物启动 | 启动 `release/mac-arm64/...app`（真实 ~/.dsh profile + lan 模式） | 日志：`dsh web: …?token=***` → `入口 URL 已就绪` → `server ready` → `LAN 代理已获取上游 dsh-auth cookie` → `窗口 chrome 注入（sidebar=36px）` → `mini window warmup ready`；LLM 模型列表成功拉取 |
| L3 LAN 业务链路 | 隔离实例（userData=/tmp/dsh-lan-test、lanPort=3099、密码 test123）+ curl | 未登录 GET `/` → 登录页 200；`POST /_auth/login` → 302 + `dsh_session`；带会话 GET `/` → **200 + 96KB SPA（`id="root"` ×2）**；上游直连 `GET :56086/` → **401**；代理响应**无 `dsh-auth-*` set-cookie 泄漏** |

结论：主窗（token→cookie）、迷你窗（独立 partition 再走 token）、局域网反代（注入上游 cookie 且不外泄）三条链路均实测通过。

## 需要确认（非阻塞）

1. 旧插件 `dsh-claude-move@0.3.0` 在 0.2.3 下被官方门闸跳过（要求 `@deepseek-ai/dsh-tools <0.2.0`）。当前策略是不自动放宽版本限制；如果你要保留该插件，需要在插件管理器里对它做 `allow-version` 精确豁免，或等插件作者发兼容版本。
2. 版本号按语义升级为 `0.2.0`（内置 dsh 0.2.x）。若希望沿用 `0.1.5` 的补丁号口径，改回即可。

## 打包踩坑（重要）

| 坑 | 现象 | 处理 |
| --- | --- | --- |
| `-c.electronDist=<本地 dist>` 只适合单架构 | 用 arm64 的 `node_modules/electron/dist` 同时打 arm64+x64 时，**x64 包的 `Contents/MacOS/DeepSeek Harness` 仍是 arm64**（electron-builder 直接复制同一份 Electron，不会按 arch 重新取），Intel 机器上直接跑不起来 | 双架构打包不要用 electronDist 走同一份 dist；让 electron-builder 自己下载对应 arch 的 Electron（CI 即如此），或为 x64 单独准备 x64 dist 再打包 |
| DMG 生成需要 hdiutil | 沙箱下 `hdiutil create` 报「操作不被允许」 | 放开权限后正常；CI/本机正常环境无此问题 |
| 版本对齐 | 根 package.json 曾钉 `@img/sharp-darwin-x64@0.35.4`，而 sharp 核心已是 0.35.5 | 对齐到 0.35.5 / libvips 1.3.4，并在 `verify-native.mjs` 增加版本一致性断言 |

## 最终产物（本机 arm64 主机制作）

| 文件 | 架构 | 验证 |
| --- | --- | --- |
| `release/DeepSeek Harness-0.2.0-arm64.dmg` | arm64 | 挂载后主二进制 arm64；启动实测通过（dsh 0.2.3-alpha.4） |
| `release/DeepSeek Harness-0.2.0-arm64-mac.zip` | arm64 | 主二进制 arm64 |
| `release/DeepSeek Harness-0.2.0.dmg` / `-mac.zip` | x64 | 用 x64 Electron dist 重新打包后校验主二进制 x86_64 + verify-native darwin-x64 |

## 推送与合并远端（2026-12-11 17:30）

| 步骤 | 结果 |
| --- | --- |
| 推送升级分支 | `feat/dsh-0.2.3-alpha.4`（a8860d0/0599206/f264c01）已推送 |
| 合并 origin/main | 远端 2 个提交（`6779877` Windows 本地服务启动修复、`34b305a` CI 沙箱修复）合并进 main，4 处冲突手工解决（package.json 取 0.2.0、lock 取本地后 install 复核、market.js 保留 runtime 垫片、smoke 保留 0.2.x 断言 + 适配 build-runtime 的 .cmd 断言） |
| 合并验证 | smoke **81/81 通过**；隔离实例 LAN 链路实测：登录 302 → 带会话 `GET /` 200 + SPA，上游直连 401，响应无 `dsh-auth-*` 泄漏 |
| 推送 main | `34b305a..c66ce9c`，本地与远端 main 已同步（0 ahead / 0 behind） |

> 保留的远端修复：LAN 反代 `selfHandleResponse` 统一转发（修复重复写响应导致的 HPE_CLOSED_CONNECTION）、HTML 注入 32MB 上限、CI Linux 无沙箱冒烟、市场夹具入仓。

## 合并后重建产物（17:30）

| 产物 | 架构 | 校验 |
| --- | --- | --- |
| `DeepSeek Harness-0.2.0-arm64.dmg` / `-arm64-mac.zip` | arm64 | 主二进制 arm64；实际启动通过（token→cookie、LAN cookie、chrome 注入、mini warmup、模型列表均正常） |
| `DeepSeek Harness-0.2.0.dmg` / `-mac.zip` | x86_64 | 主二进制 x86_64；`verify-native` darwin-x64 全绿 |
| 原生模块 | 双架构 | verify-native：sharp/koffi/node-pty/require-builtin + 版本对齐 + runtime 全绿 |

> 本轮产物由合并后的 main（86e49a8）重新打包，不再是合并前的旧包。

## 打 tag / CI 发布（2026-12-14）

`v0.2.0` tag 推送后 CI 连续失败 3 次，逐轮定位并修复（均为**测试/打包断言**问题，非产品代码）：

| 轮次 | 失败点 | 根因 | 修复 |
| --- | --- | --- | --- |
| #1 | 三平台 smoke | 断言写死 `aria-label="新建会话"`，CI runner 是 en-US | 改为优先 `[data-slot="sidebar.session.action"]`，再退化为中英文 label 正则 |
| #2 | Windows smoke ×2 / Linux verify | ① Windows 上垫片是 `pnpm.cmd`，`spawnSync` 直接跑 extensionless sh 报 ENOENT；② MINI_CSS 逐字比对受 CRLF 影响；③ Linux 仍断言 `landlock-run`（0.2.x 已换成 `node-addon-system`） | ① 按平台取 `pnpm.cmd`；② 比对前统一换行；③ 断言改为 `node-addon-system-<k>`（Windows 跳过） |
| #3 | Windows smoke ×1 | Node 18.20+ 禁止 `execFileSync` 直接执行 `.cmd`（EINVAL） | Windows 下 `shell: true` 经 cmd 解析 |
| #4 | **全绿** | — | macOS/Windows/Linux 三平台 build + smoke + verify 全通过，Release 发布成功 |

期间还发现并修掉一个**真实打包缺陷**：

> x64 包里只有 `node-addon-system-darwin-arm64`，没有 darwin-x64 —— dsh 0.2.x 的沙箱底层
> `@deepseek-ai/node-addon-system` 是 optional 平台包，未显式声明时 Intel 包会缺 `system.node`，
> 沙箱初始化失败。已显式声明 `-darwin-{x64,arm64}@0.1.2`，verify-native 增加存在性 + 版本对齐断言。

### 发布结果

| 项 | 值 |
| --- | --- |
| Release | https://github.com/qinlinglong/deepseek-harness-desktop/releases/tag/v0.2.0（draft: false） |
| macOS | `-arm64.dmg` / `-arm64-mac.zip`、`.dmg` / `-mac.zip`（x64） |
| Windows | `DeepSeek.Harness.Setup.0.2.0.exe`、`-portable.exe` |
| Linux | `DeepSeek.Harness-0.2.0.AppImage`、`dsh-desktop_0.2.0_amd64.deb` |
| 更新清单 | `latest-mac.yml` / `latest.yml` / `latest-linux.yml` |
| 插件门闸 | `dsh-claude-move` 已由作者升级到 0.4.24（显式支持 `>=0.2.3-0`），启动不再被跳过，**无需 allow-version 豁免**（`version-exemptions` 为空） |
