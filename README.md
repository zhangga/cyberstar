<p align="center">
  <img src="./assets/brand/cyberstar-banner.svg" alt="CyberStar — 个人数字助理与数字记忆底座" width="100%" />
</p>

# CyberStar

**你的个人数字助理与数字记忆底座（TypeScript 全栈）。**

> 每个人都是一颗星星，都会闪闪发亮——持续汇聚个人信号、沉淀数字记忆，点亮属于自己的数字星体。

支持 **macOS + Windows 双端运行**，前后端共享 TypeScript 类型，自带现代 **React + Tailwind 管理后台**，统一接入**飞书开放平台官方 Node SDK**（零 C++ 原生编译依赖）。

---

## 技术栈

- **运行时**：Node.js 22+（内置 `node:sqlite`，免 `node-gyp` 编译烦恼）+ TypeScript
- **后端**：Hono + `@larksuiteoapi/node-sdk`（一期推送卡片，二期无缝开启 `WSClient` 长连接收卡片按钮回调）+ `bplist-parser` + Zod
- **管理后台**：React 19 + Vite + Tailwind CSS v4 + Lucide Icons（构建后由 Hono 单端口 `127.0.0.1:8787` 托管，未来可直接外包 Tauri / Electron 做 Win+Mac 托盘桌面软件）

---

## 路线图

- **一期（已完成）**
  - **统一插件框架与事件总线**：`PluginManager` + `EventBus` + Node 22 SQLite（WAL）持久化 + SSE 实时流。
  - **React 管理后台**：总览与微信通知全链路模拟器、插件中心、过滤与隐私脱敏规则、飞书凭证校验/测试卡片/自动查 `open_id` 与群聊列表、AI 研判配置、实时事件历史、深浅色模式。
  - **Mac 微信通知监听插件（`mac_wechat`）**：WAL 安全只读解析 macOS 通知中心 SQLite + 二进制 `bplist`（兼容 macOS 15 Sequoia 与旧版 Sonoma），**不注入微信进程、零封号风险**。
- **二期（已完成）**
  - **飞书消息 AI 副驾（`feishu_copilot`）**：飞书用户态 OAuth（设备码/网页授权 + 自动续期）全量扫描单聊与群聊未读消息（无需拉机器人进群）+ AI 分级摘要与回复起草 + Card 2.0 表单确认卡片 + `WSClient` 长连接回调 + 飞书网页版后台无头静默发送（适配企业租户未开放 `im:message.send_as_user` 的场景）。
- **后续演进**
  - **数字记忆层（Memory Core）**：本地 SQLite FTS5 + 结构化人物/偏好/待办记忆沉淀与可视化星图。

---

## 快速开始

### 1. Windows 启动（本机联调与管理后台）

```powershell
cd C:\work\github\cyberstar
.\scripts\start-win.ps1
```

开发模式（后端热重载 + Vite 前端 HMR）：

```powershell
npm run dev
```

> 在 Windows 上，`mac_wechat` 会自动进入「待机」状态；可直接打开管理后台首页的**微信通知全链路模拟器**联调过滤规则、AI 研判和飞书卡片。

### 2. macOS 启动（挂微信的 Mac）

将本仓库克隆到 Mac（需 Node 22.5+）后执行：

```bash
git clone https://github.com/zhangga/cyberstar.git
cd cyberstar
chmod +x scripts/start-mac.sh
./scripts/start-mac.sh
```

**macOS 首次运行必做 3 步：**
1. 打开 **系统设置 → 隐私与安全性 → 完全磁盘访问权限（Full Disk Access）**，将运行 CyberStar 的终端（Terminal / iTerm2）加入白名单后重启终端。
2. 确认 Mac 微信已开启系统通知，且微信设置中开启「通知显示消息详情」。
3. 日常挂机时**不要让微信停留在当前焦点激活窗口**（最小化或切到其他窗口），来消息时 macOS 才会正常写入通知中心并触发转发。

随时可运行诊断命令检查 Mac 通知库权限与配置状态：

```bash
npm run doctor
```

---

## 飞书开放平台自建应用配置（4 步）

1. 在 [飞书开放平台](https://open.feishu.cn/app) 创建「企业自建应用」→「应用能力」开启 **机器人**。
2. 在「权限管理」中开通：
   - 必需：`im:message`、`im:message:send_as_bot`
   - 推荐（供后台一键查 ID）：`contact:user.id:readonly`、`im:chat:readonly`
3. 进入「版本管理与发布」→ 创建版本并确保**可用范围包含你自己** → 发布。
4. 打开管理后台「飞书与 AI 配置」，填入 `App ID`、`App Secret` 和接收 ID（可用页面内置工具一键查 `open_id` 或选群 `chat_id`），点击 **发送测试卡片** 验证。

---

## 常用命令

```bash
npm run dev          # 开发模式：Hono 热重载 + Vite 前端 HMR (http://localhost:5173)
npm run build        # 编译服务端 + 构建前端到 dist/
npm start            # 生产启动单端口服务 (http://127.0.0.1:8787)
npm run doctor       # 环境、Mac 通知库权限与配置自检
npm run test:feishu  # 使用已保存的飞书凭证发送测试卡片
npm run typecheck    # 前后端 TypeScript 严格类型检查
npm test             # 运行 Vitest 自动化测试
```
