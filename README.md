<p align="center">
  <img src="./assets/brand/cyberstar-banner.svg" alt="CyberStar — 个人数字助理与数字记忆底座" width="100%" />
</p>

# CyberStar

**你的本地优先（Local-First）个人数字助理与数字记忆底座（TypeScript 全栈）。**

> 每个人都是一颗星星，都会闪闪发亮——持续汇聚个人信号、沉淀数字记忆，点亮属于自己的数字星体。

支持 **Windows + macOS 双端运行**，基于 **Node.js 22+ 原生 `node:sqlite`**（零 C++ 原生编译依赖），前后端共享 TypeScript 类型，自带现代 **React 19 + Tailwind CSS v4 管理后台**，所有数据与记忆均保存在你本机 `data/` 目录中。

---

## 核心能力

| 模块 | 核心功能 |
|---|---|
| **飞书消息 AI 副驾** | 无需拉机器人进群：通过用户态 OAuth（设备码 / 网页授权 + 自动续期）扫描单聊、群聊、话题与免打扰群 `@我` 未读；AI 分级摘要 + 起草回复 + 智能推荐表情回复；`WSClient` 本地出站长连接收 Card 2.0 卡片按钮回调；支持**飞书网页版后台无头静默发送**（适配企业租户未开放 `im:message.send_as_user`）；支持给任意已读消息**贴表情捞回**副驾排查；低优消息自动折叠进定时汇总卡防打扰。 |
| **数字记忆层（Memory Core）** | 自动学习你发送的真实回复语气与联系人画像、沉淀高优承诺与待办；内置零依赖 **SQLite 原生中英文倒排索引 + IDF/BM25 相关性召回**；支持定时推送「今日星图复盘卡」与记忆召回透视预览。 |
| **本地工程定位与 AI 排查** | 登记本机 Git / SVN 工程后，飞书遇到技术提问时自动匹配工程与代码文件；支持 **AI 只读目录探索**（OpenAI 工具调用 / 本地只读 Codex CLI / Antigravity CLI）与本机 `ripgrep` 全仓秒搜，并一键跳转到 VS Code / Cursor 对应行号。 |
| **`/ai` 聊天改代码助手** | 在任意飞书会话发送 `/ai ...` 指令，自动关联副驾定位上下文、调用本地代码引擎（Codex CLI / AGY CLI / OpenAI 工具）改代码并跑编译测试；结果与 Diff 卡片仅**私发给你本人**确认后再执行精确 Commit / Push（支持 Git 与 SVN，并隔离原有脏文件、支持安全回滚）。 |
| **Mac 微信通知桥接** | 在 macOS 上 WAL 只读解析系统通知中心 SQLite + `bplist`（兼容 macOS 14/15），按规则过滤、隐私脱敏与 AI 研判后转发到飞书，**不注入微信进程、零封号风险**；全平台自带通知模拟器。 |
| **后台常驻与自运维** | 一键开启 Windows 无窗口开机自启（免管理员 HKCU 注册表）或 macOS LaunchAgent 常驻；内置每小时自动维护（`cyberstar.log` 大小轮转、过期草稿与历史事件/任务留存裁剪、SQLite WAL checkpoint）。 |

---

## 环境要求

- **必需**：[Node.js >= 22.5.0](https://nodejs.org/)（使用内置 `node:sqlite`，免 `node-gyp` 编译）
- **必需（核心功能）**：一个飞书/Lark 企业自建应用（见下方配置步骤）
- **可选（按需增强）**：
  - **Chrome 或 Edge**：开启「飞书网页版发送通道」时复用本机浏览器（Playwright 无需额外下载大体积内核）
  - **`ripgrep` (`rg`)**：大幅提升大仓库代码搜索与 AI 目录定位速度
  - **Codex CLI (`codex`) 或 Antigravity CLI (`agy`)**：支持在 AI 引擎或 `/ai` 代码助手中免 API Key 调用本地 CLI

---

## 桌面客户端安装（推荐普通用户，免装 Node.js）

不想安装 Node.js 或操作命令行？直接从 [GitHub Releases](https://github.com/zhangga/cyberstar/releases/latest) 下载对应系统的桌面安装包：

- **Windows**：下载 `CyberStar-Setup-x.y.z.exe` 双击安装（免管理员权限，数据保存在 `%APPDATA%\CyberStar\data`，升级不丢数据）。
- **macOS**：下载 `CyberStar-x.y.z-arm64.dmg`（Apple Silicon）或 `x64.dmg` 拖入「应用程序」文件夹（数据保存在 `~/Library/Application Support/CyberStar/data`）。

桌面版自带**系统托盘常驻、原生开机自启、单实例防重开、端口冲突自动顺延**以及**客户端自动更新检查**（右键托盘图标即可手动检查更新或立即扫描飞书未读）。

> 首次运行未签名安装包提示说明：Windows 若出现 SmartScreen 提示，点「更多信息 → 仍要运行」；macOS 首次打开若提示无法验证开发者，可右键选择「打开」或在终端执行 `xattr -cr /Applications/CyberStar.app`。

### 开发者本地打包 & 自动发版

```bash
npm run desktop:dev       # 本地启动 Electron 桌面端开发联调
npm run desktop:dist:win  # 本机打包 Windows NSIS 安装包到 release/
npm run desktop:dist:mac  # 本机打包 macOS DMG 安装包到 release/
```

升级版本号并推送标签（推荐 `npm version patch && git push --follow-tags`）会自动触发 [.github/workflows/release.yml](./.github/workflows/release.yml) 并行构建 Windows `.exe` 与 macOS `.dmg`/`.zip`，发布到 GitHub Releases 并生成自动更新清单 `latest.yml` / `latest-mac.yml`。

---

## 3 分钟源码快速开始（开发者）

### 1. 克隆仓库

```bash
git clone https://github.com/zhangga/cyberstar.git
cd cyberstar
```

### 2. 一键启动（自动检查 Node 版本、安装依赖、按需构建并打开管理后台）

**Windows（PowerShell）：**

```powershell
.\scripts\start-win.ps1
```

**macOS：**

```bash
chmod +x scripts/start-mac.sh scripts/service-mac.sh
./scripts/start-mac.sh
```

> 启动后浏览器会自动打开 [工作台](http://127.0.0.1:8787)。首次使用时，按「快速上手」的四步提示完成基础配置。按 `Ctrl + K`（macOS 使用 `⌘ + K`）可查找页面、设置和工作台里的待处理事项。

工作台汇总飞书回复、承诺待办、AI 任务和 Meego 评论提案。点击事项可定位到对应记录。「查看全部飞书回复」包含待确认和发送失败的草稿。点击今日草稿、新增记忆、今日完成任务或今日微信事件，可查看本机当天零点以来的对应记录。事件总量保留全部日期。

在「快速查找」中搜索「免打扰」，可分别定位到微信通知和飞书副驾的设置。也可直接搜索「专注」「后台巡检」「快捷操作」。点击结果旁的星标，将页面或设置固定到侧栏和查找顶部。常用入口与草稿快捷操作保存在当前浏览器。

飞书副驾的收件箱可直接开启 1 小时或 2 小时专注。「快捷操作」可为草稿固定最多 4 项表情或文字操作。发送表情前有 4 秒可撤销，倒计时内离开收件箱或切到后台会自动撤销。表情会直接发到原会话，网页版「仅填入」仅适用于文字。跨「巡检策略」「AI 能力」「通道与诊断」修改副驾参数后，点「保存全部设置」一次应用，插件开关和授权仍即时生效。

AI 任务的「进行中」包含排队、运行、提交和执行中的任务。已取消、已回退、失败和已完成分别统计。搜索后各状态数量只包含匹配的任务，切换筛选会保留搜索词。「今日完成」按任务本轮首次完成或提交的时间统计，后续同步回复不会重复计入。升级前的已完成或已提交记录使用当时的最后更新时间估算。

办公动作的「重新拟定」只更新待确认方案。任务轮次或发送方式改变后，请在最新页面或卡片中核对方案和回复，再确认写入或发送。

在「设置 → 通用与备份」中可切换通用办公和研发工程师模式。通用办公模式隐藏 AI 任务页，飞书副驾仍可指定工程追问和使用只读网络自检。使用代写方案前，先在研发模式的「AI 任务 → 执行策略」启用办公动作并选择「写入前确认」。

「工作台 → 微信通知模拟器」和「飞书副驾」里的模拟功能默认只演练。需要实际投递时，请先核对接收目标。网页版选择「仅填入」后，还需在飞书手动发送。副驾和 AI 任务会保留填入状态，刷新后可在原会话核对发送结果。

「设置 → AI 模型」会在当前页面分别保留各个来源的未保存参数。保存仅应用当前来源，离开页面前请处理其他来源的草稿。

在「设置 → 飞书接入」中按回车查询邮箱或手机号，只会查询接收人。切换接收目标类型时会保留各类型已填的内容。切换飞书应用、平台或 AI 服务来源时，如有已保存的密钥，请为新服务重新填写。

在「设置 → 通用与备份」中，覆盖恢复需要同时包含记忆、联系人画像和回复样本三个列表。请先核对各项数量，空列表会清空对应数据。缺少列表的备份可改用合并导入。恢复配置时，若备份的飞书平台、应用或 AI 服务来源与本机已保存的密钥不匹配，会保留本机对应的整组配置。

「飞书副驾 → 巡检策略」可分别设置已处理和待确认草稿的保留时间。升级旧配置或恢复旧备份时，待确认与失败草稿至少保留 72 小时，原设置更长时沿用原时长。已处理保留时间设为 0 时仍会关闭自动清理。

### 3. （可选）以后台无窗口常驻方式运行与开机自启

完成首次配置后，可在「飞书副驾 → 通道与诊断」中设置开机自启，也可以通过命令行配置。

**Windows：**

```powershell
npm run service:win -- -Action start      # 无窗口后台启动
npm run service:win -- -Action install    # 开启登录自启（免管理员）
npm run service:win -- -Action status     # 查看运行状态与日志路径
npm run service:win -- -Action restart    # 重启加载最新构建
```

**macOS：**

```bash
./scripts/service-mac.sh start            # 启动 LaunchAgent 常驻
./scripts/service-mac.sh status           # 查看状态与日志
./scripts/service-mac.sh uninstall        # 卸载开机自启
```

---

## 飞书开放平台配置指南

### 第一步：创建应用与基础机器人通道（必做）

1. 前往 [飞书开放平台](https://open.feishu.cn/app)（国际版为 [Lark Open Platform](https://open.larksuite.com/app)）创建「企业自建应用」。
2. 在「应用能力」中开启 **机器人**。
3. 在「权限管理」中开通基础权限：
   - 必需：`im:message`、`im:message:send_as_bot`
   - 推荐（支持后台一键查 `open_id` 与群列表）：`contact:user.id:readonly`、`im:chat:readonly`
4. 在「版本管理与发布」中创建版本，确保**可用范围包含你自己**并发布。
5. 在 **「设置 → 飞书接入」** 中填写 `App ID` 和 `App Secret`，验证并保存。需要查询接收目标时，展开「查询个人或群聊 ID」，使用已保存的凭证查询。填入接收目标后，点击「发送测试卡片」并核对收件人。测试后记得保存飞书配置。
6. 在 **「设置 → AI 模型」** 中配置 OpenAI 兼容接口，或选用本机 `Codex CLI` / `Antigravity CLI`。连接测试使用当前填写的参数，测试成功后需单独保存。

### 第二步：开启飞书消息 AI 副驾与 `/ai` 指令（推荐）

1. 打开 **「飞书副驾 → 通道与诊断」**。
2. 点击 **「一键补齐消息权限与回调」**，按链接确认补齐用户态消息读取权限与 `card.action.trigger` / `im.message.receive_v1` 长连接回调。
3. 点击 **「设备码授权（推荐）」** 完成用户态登录（支持 `refresh_token` 自动续期）。
4. 若企业租户未开放 `im:message.send_as_user`：在「3. 飞书网页版发送通道」中点击 **「打开飞书网页版登录」** 扫码登录一次，随后即可点击 **「切后台静默」** 长期无窗口静默发送。
5. 在 **「巡检策略」** 中选择巡检频率、免打扰时段和汇总时间，保存后开启「后台巡检」。回到「收件箱」查看和处理回复草稿。

---

## macOS 微信通知监听首次配置（可选）

若在 macOS 上启用 `mac_wechat` 插件转发微信消息到飞书：

1. 打开 **系统设置 → 隐私与安全性 → 完全磁盘访问权限（Full Disk Access）**，将运行 CyberStar 的终端（或 `node`）加入白名单后重启。
2. 在系统通知设置与微信设置中开启「通知显示消息详情」。
3. 日常挂机时保持微信不在前台激活窗口（最小化或切到其他应用），macOS 才会正常写入通知中心并触发只读转发。
4. 随时运行 `npm run doctor` 检查通知库可读性与权限状态。

---

## 安全与隐私设计

- **本地优先**：所有记忆、草稿、联系人画像与凭证均保存在本地 `data/cyberstar.db`（POSIX 自动设置 `0700`/`0600` 权限）；代码搜索不上传完整仓库源码。
- **控制面防护**：本地 HTTP 服务校验 `Host` 与 `Origin`（防 DNS Rebinding 与跨站 CSRF），OAuth 回调页启用严格 HTML 转义与 CSP，飞书卡片回调采用 fail-closed Owner 鉴权并校验 `cardMessageId`。
- **代码沙箱与防误操作**：`/ai` 代码助手与目录调研使用 `realpath` 校验防符号链接越狱，按完整路径段封禁 `.git`/`.env`/`.ssh`/`.aws` 等敏感目录文件，子进程剥离 `CYBERSTAR_*` 环境变量并脱敏输出；提交/推送、回滚、清空、注销授权与删除操作均配二次确认弹窗。

---

## 常用命令

```bash
npm run dev          # 开发模式：Hono 热重载 + Vite 前端 HMR (http://localhost:5173)
npm run build        # 编译服务端 + 构建前端分包到 dist/
npm start            # 生产启动单端口服务 (http://127.0.0.1:8787)
npm run doctor       # 环境、Mac 通知库权限与飞书/AI 配置自检
npm run test:feishu  # 使用已保存的飞书凭证发送测试卡片
npm run typecheck    # 服务端 + 前端 + 测试全量 TypeScript 严格类型检查
npm test             # 运行全部 Vitest 自动化测试
```

---

## 环境变量说明

所有配置均可直接在管理后台 Web UI 中修改并持久化；如需通过环境变量或 `.env` 指定初始值，可复制 [.env.example](./.env.example) 为 `.env` 后按需修改。

## License

本项目基于 [MIT License](./LICENSE) 开源。
