# T-138：dsh-pet-lite 适配 DSH 0.4.x / Cordis 4.3 证据

本目录记录 `dsh-pet-lite` 从 v0.3.4（DSH 0.3）升级到 v0.4.0（DSH 0.4.x / Cordis 4.3）的真实运行对照与验证结果。

## 版本与环境

| 项 | Before | After |
| --- | --- | --- |
| dsh-pet-lite | 0.3.4（tag `v0.3.4`） | 0.4.0（本分支） |
| DSH CLI | 0.3.0-rc.4 | 0.4.0-rc.1 |
| Cordis | 4.2.0-alpha.4 | 4.3.0 |
| 共享依赖 | dsh-h3 0.3.0 / dsh-taiwind 0.4.2 | dsh-h3 0.5.0 / dsh-taiwind 0.5.0 |
| Electron 运行时 | 44.7.0（宿主随包 `DSH Tauri.exe`） | 同左 |
| 系统 | Windows 11 x64（10.0.26300） | 同左 |
| 浏览器 | Chromium / Playwright 1.64.1 | 同左 |
| 视口 / 缩放 | 1440×900 @2x | 同左 |

After 的 catalog 已同步：DSH 包 0.4.0-rc.1、Cordis 4.3.0、`dsh-h3 ^0.5.0`、`dsh-taiwind ^0.5.0`；lockfile 实际解析为 dsh-h3 0.5.0 / dsh-taiwind 0.5.0，无旧版钉死。`dsh-pet-component` 0.2.5（仅 React 19 peer）、`dsh-tauri` 0.6.7、`dsh-tauri-ui` 0.6.7 已是 npm 最新版；后两者的 client 类型仍引用旧 `@deepseek-ai/dsh-client-runtime/client`，无 0.4 兼容新版发布；本插件源码已用 `sdk.ts` / `ui.tsx` 边界适配层，不导入它们，因此不阻断构建与运行，但它们的上游适配仍是独立后续项。

## 本次修正的 0.4 适配点

- `workspace/session-stop` 在 DSH 0.4 改为 `{ sessionIds }` 列表，宿主的会话监听现在逐个摘除对应桌宠气泡（旧 `sessionId` 字段在 0.4 不再出现）；补单测覆盖多会话停止与空/畸形载荷。
- 桌面 Electron 路径解析新增 `DSH_NODE_EXECUTABLE`（DSH 0.4 shell-env 的标准注入；保留 `DSH_ELECTRON_PATH` / `DSH_NODE` / 落地目录兜底），补单测。
- 截图脚本 `scripts/shoot.mjs` 适配 0.4 账号菜单入口，并可等待预设缩略图加载。
- E2E 增加真实 DSH 设置面板 / `settings.section` slot / 账号菜单宠物开关断言。
- `engines.dsh` 改为 `>=0.4.0-rc.1 <0.5.0`，版本按 0.x breaking 惯例升为 0.4.0，README 注明不再支持 0.3.x。

## 真实 DSH 设置面板与账号菜单对照

同一份 `scripts/shoot.mjs` 在两套环境运行：全新临时 `DSH_HOME`、安装对应版本 tarball、进入账号菜单截图、点击设置并打开「宠物」分区。两边均输出 `ACCOUNT_MENU ["设置Ctrl+Alt+,","启用宠物","意见反馈","登录"]`、`DIAG hasPetPage=true`、`ERRORS (none)`。

对应 Before/After 截图（`before-account-menu.png`、`after-account-menu.png`、`before-pet-settings.png`、`after-pet-settings.png`）随 PR 附件提供，未提交进仓库。

## Electron 透明桌宠窗口对照

Before/After 都使用 Electron 44.7.0 的 helper 真实窗口，页面与素材来自各自真实 DSH 宿主路由（本地同源代理注入会话 Cookie 后由 helper 加载；透明窗口截图时叠加中性浅灰底色以便查看）。两版均正确渲染 Maid DeepSeek Whale 预设，无报错：

对应 Before/After 桌面窗口截图（`before-desktop-window.png`、`after-desktop-window.png`）随 PR 附件提供，未提交进仓库。

真实宿主桌面桥开启/关闭对照（由插件 host 自己按 Electron 解析结果拉起窗口；After 仅依赖 `DSH_NODE_EXECUTABLE`，未设置 `DSH_PET_ELECTRON_PATH`；Before 用旧插件支持的 `DSH_PET_ELECTRON_PATH`）：

- Before：`before-desktop-real.json`，`desktop_supported=true`，启用后 `desktop_open=true`、Electron 进程数 35→39，关闭后 `desktop_open=false`。
- After：`after-desktop-real.json`，`desktop_supported=true`，启用后 `desktop_open=true`、Electron 进程数 36→39，关闭后 `desktop_open=false`。

## 行为回归（真实 Electron 窗口 + 假宿主 SSE）

`scripts/verify-behavior.mjs` 与 `scripts/verify-drag.mjs` 在两版各自运行，日志已保存：`before-verify-*.txt` / `after-verify-*.txt`。覆盖透明置顶窗口的启动贴角、尺寸 50%/100%/150%、气泡（thinking/working/success/error/中止收起）、抛射开关、双击唤起 `dsh://open`，以及跨屏拖拽；Before 与 After 均全部通过。

## 自动化验证（After，本机）

- `pnpm install --frozen-lockfile`：通过。
- `pnpm run lint`：通过。
- `pnpm run typecheck`：通过。
- `pnpm run build`：通过（publint 无问题）。
- `pnpm run test -- --run`：193 个单测 + 5 个真实 DSH 0.4.0-rc.1 E2E（含设置面板 slot 挂载）共 18 文件 / 198 项全部通过，`DSH_E2E_REQUIRED=1`；分别以 CI 同款 pnpm 全局安装（命中宿主噪声、分类器生效）和关闭全局虚拟存储的干净安装复跑均通过。
- GitHub Actions main 近期运行 52914393341 / 52914471648 / 52914577215 均为 success（三平台 CI，DSH 0.4.0-rc.1）。

## CI 第二轮失败根因与修复（DSH 0.4.0-rc.1 全局安装布局）

PR #7 head `85e600d` 的 workflow run 52922938848（Ubuntu / Windows / macOS）均在 `test/e2e/smoke.spec.ts` 最后的 `getDshErrors()` 断言收到 6 条宿主控制台错误，全部为 `gateway/definition-unavailable: ... its strict definition was withdrawn and SRC fallback is forbidden`（`dynamicCordisRunner/syncInspectManifest` 两次、`dynamicCordisRunner/inventory` 两次、`sessionStatus/follow` 一次、`session/control` 一次）。

对照实验（本机 Windows，全新临时 `DSH_HOME`，英文 locale）：

- 与 CI 相同的 `pnpm install -g @deepseek-ai/dsh@0.4.0-rc.1`（pnpm 11.15.1）全局安装：**空白宿主（不装 dsh-pet-lite）** 同样收到完全相同的 6 条错误；宿主 stderr 打印 `typert-loader` 的 `AggregateError`：`@deepseek-ai/dsh-file-reference` 与 `@deepseek-ai/dsh-web` 的 `./typert` 产物导入 `zod` 失败（`ERR_MODULE_NOT_FOUND`，这两个包未在 `dependencies` / `peerDependencies` 声明 `zod`）。`typert-loader` 注册失败后 strict 定义被撤回，但客户端 `typert.local.hasSeen()` 为真，于是后续远程调用全部报「strict definition was withdrawn」。
- 同一 rc.1 包在本地虚拟存储布局安装（pnpm 11/12 的本地 install 或 pnpm 本地目录）：宿主无任何 `typert-loader` 警告，浏览器 0 错误，smoke 5/5 通过。
- 全局安装时追加 `--config.enable-global-virtual-store=false`（让全局安装也使用含 `.pnpm` 祖先目录的本地虚拟存储布局）：宿主无警告，插件已安装场景 0 错误。
- `@deepseek-ai/dsh@0.4.0-rc.2` 的 `dsh-file-reference` / `dsh-web` 仅升级版本号，仍未声明 `zod`，因此升级 rc.2 不能修复该问题。

结论：这 6 条错误是 DSH 0.4.0-rc.1 的包声明缺陷在 pnpm 11 全局虚拟存储布局下的宿主行为，与 `dsh-pet-lite` 代码和注册的 slot 无关，不是测试竞态。

修复保留严格的 `expect(getDshErrors()).toEqual([])` 零错误断言：`test/__setup__/dsh-errors.ts` 对宿主噪声做精确分类——仅当宿主启动日志同时出现 `typert-loader`、`Cannot find package 'zod'`、`@deepseek-ai/dsh-file-reference` 与 `@deepseek-ai/dsh-web` 时，才过滤由 `@deepseek-ai/dsh-api-gateway/client.js` 抛出的上述四类（6 条）错误；插件来源错误、HTTP 错误、其它宿主错误以及宿主健康时的相同文案仍会保留并使断言失败。分类器由 `test/unit/dsh-errors.test.ts` 单测覆盖。

README 记录本地使用 `pnpm --config.enable-global-virtual-store=false install -g @deepseek-ai/dsh@0.4.0-rc.1` 可彻底避免该宿主噪声，插件 E2E 另有对首屏、账号菜单、设置分区和宠物面板的断言，未删除或放宽任何断言。CI workflow 本轮保持原安装命令；后续具备 workflow 权限时可直接采用同一安装参数从根因消除宿主噪声。

## 平台限制

本机仅 Windows 11 x64，以上 Electron 真实窗口、透明置顶、拖拽与桌面桥证据只覆盖 Windows。Linux（X11/XWayland 指针轮询）与 macOS 的宿主分支、macOS 专用素材尚未在本机真实桌面验证；CI 的 Ubuntu/macOS job 运行无头浏览器 E2E 与单测，不启动 Electron GUI 窗口。跨平台发布前如需更强保证，应在对应系统补跑 `verify-behavior` / `verify-drag` / `verify-desktop-real`。
