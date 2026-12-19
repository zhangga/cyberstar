import type { SafeAppConfig, UiMode } from "../../shared/schemas.js";

export interface SettingLink {
  title: string;
  group: string;
  target: string;
}

type Entry = SettingLink & { aliases: string; developerOnly: boolean };
type Field<K extends string> = [key: K, title: string, aliases?: string, developerOnly?: boolean];

// Targets contain identifiers only. Never index current form values or credentials.
function fields<K extends string>(group: string, base: string, items: Field<K>[]): Entry[] {
  return items.map(([key, title, aliases = "", developerOnly = false]) => ({
    group, title, target: base + key, aliases: aliases + " " + key, developerOnly,
  }));
}

type CopilotField = keyof SafeAppConfig["feishuCopilot"];
const catalog = [
  ...fields("设置 · 飞书接入", "/settings#feishu/", [
    ["platform", "飞书平台版本", "飞书国内版 国际版 Lark domain"],
    ["app-id", "飞书 App ID", "应用凭证 机器人 应用ID AppID 自建应用"],
    ["app-secret", "飞书 App Secret", "应用凭证 应用密钥 机器人 AppSecret"],
    ["recipient-type", "接收目标类型", "接收人 个人 群聊 邮箱 企业 user_id open_id chat_id"],
    ["recipient", "接收目标 ID", "接收人 收件人 飞书邮箱 企业 user_id open_id chat_id"],
    ["lookup-email", "按邮箱查询个人 ID", "查询个人或群聊 查找接收人 open_id email"],
    ["lookup-phone", "按手机号查询个人 ID", "电话 查找接收人 open_id mobile"],
    ["lookup-group", "拉取群聊列表", "查询群聊 获取群 ID chat_id 群号"],
    ["verify-feishu", "验证应用凭证", "机器人 授权 验证密钥"],
    ["test-feishu", "发送测试卡片", "试发 测试消息"],
    ["feishu-guide", "飞书开放平台配置指引", "创建应用 机器人 权限 发布 教程"],
  ]),
  ...fields("设置 · AI 模型", "/settings#ai/", [
    ["ai-enabled", "启用 AI 研判和草稿改写", "开关 关闭 智能分级 摘要"],
    ["ai-provider", "AI 模型来源", "切换 引擎 供应商 提供商 后端 OpenAI API Codex Gemini Antigravity AGY CLI"],
    ["model-name", "模型名称", "模型列表 本地订阅 默认模型"],
    ["ai-key", "API Key", "apikey API 密钥 OpenAI 令牌 token"],
    ["ai-base", "API Base URL", "接口地址 服务地址 自定义中转 OpenAI /v1 baseurl"],
    ["ai-presets", "模型快捷预设", "DeepSeek 方舟 豆包 Ollama 本地模型"],
    ["cli-bin", "本机 CLI 路径", "agy Codex Antigravity 命令行 可执行文件"],
    ["effort", "推理强度", "reasoning effort 低 中 高"],
    ["timeout", "AI 超时", "连接超时时间 秒 timeout"],
    ["ai-prompt", "微信通知研判提示词", "高级设置 系统提示词 system prompt"],
    ["test-ai", "测试 AI 连通", "连接测试 校验 检测模型"],
  ]),
  ...fields("设置 · 通用与备份", "/settings#general/", [
    ["runtime", "当前运行环境", "本机版本 主机名 桌面端 独立服务 加密 凭证"],
    ["data-directory", "本地数据目录", "配置文件 数据库 记忆 路径 位置"],
    ["interface-mode", "界面使用模式", "通用办公模式 研发工程师模式 开发者 切换模式"],
    ["pause-developer", "办公模式下关闭研发能力", "关闭监听 自动排查 工程注入 /ai"],
    ["enterprise-extension", "字节研发平台扩展", "企业扩展 企业集成"],
    ["export-backup", "导出 JSON 备份", "数字记忆 配置迁移 数据"],
    ["import-backup", "导入备份", "配置迁移 恢复数据"],
    ["restore-mode", "备份导入模式", "合并去重 清空 覆盖恢复"],
  ]),
  ...fields("过滤与隐私 · 微信通知", "/rules#", [
    ["rule-quiet", "微信夜间免打扰", "微信免打扰 静音 勿扰 静默 安静时段 免打扰时间 quietHoursEnabled"],
    ["rule-start", "免打扰开始时间", "夜间 开始时段 quietStart"],
    ["rule-end", "免打扰结束时间", "夜间 结束时段 quietEnd"],
    ["rule-allow", "白名单联系人和群名", "优先放行 白名单规则 whitelist"],
    ["rule-only", "仅转发白名单模式", "仅白名单 开关"],
    ["rule-deny", "黑名单联系人和群名", "屏蔽 拦截 黑名单规则 blacklist"],
    ["rule-urgent", "紧急关键词", "高优先级 提醒 关键字"],
    ["rule-mute", "屏蔽关键词", "过滤 撤回 表情包 关键字"],
    ["rule-mask", "隐私脱敏模式", "隐藏微信原文 飞书通知卡片 隐私保护"],
    ["rule-dedup", "去重窗口", "去重时间 重复消息 重复通知 秒"],
  ]),
  ...fields("飞书副驾", "/copilot#", [
    ["strategy", "巡检策略", "扫描选项"],
    ["capabilities", "AI 能力", "草稿能力"],
    ["channels", "通道与诊断", "接入状态"],
    ["inbox/autoScan", "后台巡检", "自动巡检 后台自动扫描 开启巡检 关闭巡检"],
    ["inbox/focus", "专注静音", "专注模式 结束专注 一小时 两小时 1小时 2小时"],
    ["inbox/actionShortcuts", "快捷操作", "快速回复 表情回复 常用操作 固定操作 回复快捷键"],
    ["outstanding", "待处理飞书回复", "待确认和发送失败"],
    ["today-drafts", "今日草稿", "今天的草稿"],
  ]),
  ...fields("工作台", "/", [
    ["#value-1", "今日价值统计", "节省操作 打扰 草稿采纳率 反馈 差点忘了"],
    ["#value-7", "近 7 天价值趋势", "七天 周报 7天 趋势"],
    ["#value-30", "近 30 天价值趋势", "三十天 月报 30天 趋势"],
    ["#simulate", "微信通知模拟器", "模拟演练 测试通知 模拟微信"],
    ["memory#add", "新建记忆或待办", "创建待办 新建待办"],
    ["memory#terms", "术语库", "知识记忆 术语解释 黑话 记住 查询 更新 忘记"],
    ["memory#project-rules", "工程定位规则", "数字记忆 工程匹配 优先查找 目录 记住"],
    ["memory#today", "今日新增记忆", "今天的记忆"],
    ["memory#commitments", "承诺追踪", "双向承诺 到期 逾期 待办 顺延 今天 明天"],
    ["memory#commitments-mine", "谁在等我", "我的承诺 我来办"],
    ["memory#commitments-theirs", "我在等谁", "对方承诺 催办 等对方 交付 验收"],
    ["matters#new", "新建托管事项", "事项托管 持续跟进 阻塞 盯一下"],
    ["memory#habits", "个人习惯学习", "忽略 群聊汇总 回复风格 停止学习 暂停学习 清空习惯"],
    ["ai-commands#today-completed", "今日完成任务", "今天已完成 已提交"],
  ]),
  ...fields<CopilotField>("飞书副驾 · 巡检策略", "/copilot#strategy/", [
    ["quietHoursEnabled", "飞书副驾免打扰", "工作时段外自动静音 工作时间 勿扰 静默 免打扰时间"],
    ["quietWorkStart", "工作时段开始时间", "免打扰 上班"],
    ["quietWorkEnd", "工作时段结束时间", "免打扰 下班"],
    ["quietWeekends", "周末全天静音", "免打扰 双休"],
    ["quietAllowUrgentMentions", "静音时仍提醒 @我 和高优消息", "紧急提及"],
    ["pollIntervalSeconds", "自动扫描间隔", "巡检频率 轮询 秒"],
    ["lookbackMinutes", "扫描回溯时长", "分钟 窗口"],
    ["maxChatsPerScan", "单次会话上限"],
    ["maxNewDraftsPerScan", "单次新草稿上限"],
    ["includeP2P", "扫描单聊", "消息范围 私聊"],
    ["includeGroups", "扫描群聊", "消息范围"],
    ["excludeMuted", "跳过免打扰群的普通消息", "静音群"],
    ["scanMutedForMentions", "免打扰群仍查找 @我", "静音群"],
    ["includeThreadReplies", "检查话题内的回复与提及", "消息范围"],
    ["includeBotMentions", "接收机器人直接 @我 的消息", "提及"],
    ["includeMentionAll", "将 @所有人 也视为 @我", "提及"],
    ["notificationMode", "即时提醒范围", "推送 通知模式 标准 减少群聊提醒 仅高优和 @我 降噪 消息太多"],
    ["autoResolveReplies", "自动标记我已回复的消息", "原会话 引用回复 自动收起 已处理 重复提醒 恢复草稿"],
    ["lowUrgencyDigestEnabled", "低优消息合并汇总", "提醒 摘要"],
    ["digestSchedule", "汇总方式", "定时 固定时间"],
    ["digestTimes", "每日汇总时间", "定时提醒"],
    ["digestIntervalMinutes", "汇总间隔", "分钟"],
    ["draftRetentionHours", "已发送、已处理和已忽略草稿保留时间", "清理 过期"],
    ["pendingDraftRetentionHours", "待确认和发送失败草稿保留时间", "清理 过期"],
  ]),
  ...fields<CopilotField>("飞书副驾 · AI 能力", "/copilot#capabilities/", [
    ["enableImageRecognition", "识别聊天图片", "图片识别 截图"],
    ["enableFileReading", "读取消息附件", "文件 文档"],
    ["enableHistorySearch", "查找历史消息", "搜索聊天记录"],
    ["calendarAwareDrafts", "参考飞书日程", "日历 会议 空档"],
    ["enableLinkResolution", "解析消息中的链接", "链接识别 文档 表格 公开网页 X 帖子 Twitter"],
    ["autoResolveInternalLinks", "起草前自动读取链接", "自动解析工作链接 自动解析内部链接 公开网页"],
    ["linkResolverDomains", "交给本地 Agent 解析的其他可信域名", "其他自动解析域名 链接 白名单"],
    ["enableQuickNetworkProbe", "只读网络自检", "网络连通性"],
    ["enableEmojiReactions", "推荐表情回复", "emoji"],
    ["reactionRecallEnabled", "用表情唤回已读消息", "emoji"],
    ["reactionRecallEmoji", "唤回表情", "emoji"],
    ["appendAiGeneratedTag", "在回复末尾附加 AI 标识", "AI 生成 标签"],
    ["aiGeneratedTagText", "AI 标识文案", "AI 生成 标签"],
    ["systemPrompt", "副驾系统提示词", "高级设置 system prompt"],
  ]),
  ...fields<CopilotField | "auth" | "webLogin" | "simulator" | "ws" | "autostart">("飞书副驾 · 通道与诊断", "/copilot#channels/", [
    ["auth", "飞书用户授权", "登录 OAuth 权限"],
    ["webLogin", "网页版登录", "浏览器 扫码"],
    ["simulator", "模拟演练", "测试 消息"],
    ["ws", "长连接诊断", "WebSocket 状态"],
    ["autostart", "开机自启", "后台服务 自动启动"],
    ["replyDeliveryMode", "回复发送方式", "本人回复通道 开放接口 网页版"],
    ["wsCallbacksEnabled", "启用卡片回调", "长连接"],
    ["webAutoFillOnly", "网页版仅填入草稿", "手动发送 自动填充"],
    ["webHeadlessSend", "后台静默发送", "网页版 无头 自动发送"],
    ["webBrowserChannel", "使用浏览器", "网页版 Chrome Edge"],
    ["webMessengerUrl", "飞书网页版入口", "URL 地址"],
    ["webCdpUrl", "Chrome CDP 地址", "网页版浏览器调试"],
  ]),
  ...fields<keyof SafeAppConfig["aiCommand"]>("AI 任务 · 执行策略", "/ai-commands#config/", [
    ["enabled", "监听 /ai 指令", "AI 代码助手 开关"],
    ["prefix", "指令触发前缀", "/ai"],
    ["engine", "本地代码执行引擎", "Codex AGY OpenAI"],
    ["commitMode", "修改代码后的提交策略", "git commit 推送"],
    ["executionPolicy", "外部动作执行策略", "写入前确认 表格 文档 浏览器 桌面"],
    ["enableFullLocalCapabilities", "完整本地能力", "权限"],
    ["allowDirectCommitKeyword", "关键词快捷放行", "直接提交"],
    ["allowExternalActionExecution", "允许执行外部动作"],
    ["allowBareBotDm", "机器人私聊免前缀", "单聊"],
    ["timeoutSeconds", "单任务超时", "秒"],
    ["lookbackMinutes", "指令回溯窗口", "分钟"],
    ["codexModel", "Codex 指定模型"],
    ["agyModel", "AGY 指定模型"],
    ["extraSystemPrompt", "附加工程规范和提交约束", "提示词 prompt"],
  ]),
  ...fields<keyof SafeAppConfig["memory"]>("数字记忆 · 回复风格样本与策略", "/memory#samples/", [
    ["enabled", "启用数字记忆", "记忆引擎"],
    ["learnFromReplies", "从回复中学习", "自动学习 回复样本"],
    ["learnFromChat", "从日常飞书聊天学习我的表达", "聊天记录 口头禅 语气 主动发言 表达习惯 日常聊天"],
    ["injectIntoDrafts", "在草稿中引用记忆", "记忆注入"],
    ["injectIntoTasks", "在 AI 任务中引用术语与项目事实", "知识记忆"],
    ["injectProjectsIntoDrafts", "在草稿中注入工程信息", "工程注入 关联本地工程", true],
    ["autoInvestigateOnDraft", "草稿触发工程自动排查", "代码排查", true],
    ["autoExtractCommitments", "自动提取承诺和待办"],
    ["morningBriefingEnabled", "今日待办晨报", "早报 早间简报 今日重点 定时推送"],
    ["morningBriefingTime", "晨报推送时间", "早报"],
    ["dailyRecapEnabled", "今日星图复盘卡", "晚报 日报 定时推送"],
    ["dailyRecapTime", "复盘推送时间", "晚报 日报"],
    ["autoDistillProfiles", "自动提炼联系人画像", "蒸馏"],
    ["profileDistillTime", "画像提炼时间"],
    ["profileDistillIntervalDays", "画像提炼间隔"],
    ["profileDistillMaxChatsPerRun", "单次提炼会话上限", "画像"],
    ["profileDistillMinNewMessages", "画像提炼最少新消息数"],
    ["profileDistillImportReplySamples", "提炼画像时导入回复样本"],
  ]),
  ...fields<keyof SafeAppConfig["meegoAgent"]>("插件中心 · Meego 巡检", "/plugins#meego/", [
    ["includeAssigned", "指派给我的工单"],
    ["includeWatched", "关注人包含我的工单"],
    ["windowStart", "巡检开始时间"],
    ["windowEnd", "巡检结束时间"],
    ["morningDeliverTime", "晨间推卡时间"],
    ["maxItemsPerRun", "每次最多分析的工单数"],
    ["scheduleMode", "巡检触发模式", "定时 空闲"],
    ["notifyMode", "工单通知方式"],
    ["checkIntervalMinutes", "检查间隔", "分钟"],
    ["requireSystemIdle", "要求系统空闲"],
    ["minIdleMinutes", "空闲分钟数"],
    ["maxDailyAnalyses", "每日最多分析"],
    ["maxDeepInvestigationsPerRun", "单轮代码深查"],
    ["maxCandidatesPerRun", "单轮核对工单"],
    ["maxPendingProposals", "待审积压上限", "提案"],
    ["maxCardsPerDeliver", "单次推送卡片上限"],
    ["todoScope", "工单待办范围"],
    ["watchedLookbackDays", "关注单回看天数"],
    ["cooldownHoursPerItem", "同单冷却期"],
    ["projectKeys", "指定空间", "项目 project_key"],
    ["workItemTypes", "关注单类型", "issue story"],
    ["cliBin", "Meego CLI 命令", "bytedcli 路径"],
    ["aiGeneratedTagText", "评论 AI 标识文案"],
    ["extraGuidance", "工单分析自定义偏好", "提示词"],
    ["enableProjectInvestigation", "联动本地工程代码排查"],
    ["enableLinkResolution", "只读解析工单关联链接"],
    ["appendAiGeneratedTag", "发布评论时附带 AI 初判标识"],
  ]),
  ...fields("插件中心", "/plugins", [
    ["", "插件开关与重启", "微信通知监听 飞书副驾"],
    ["#mac-wechat", "Mac 微信通知监听参数", "macOS 通知数据库路径 应用标识 轮询间隔"],
    ["#proposals", "Meego 评论提案", "待审队列 工单"],
  ]),
  ...fields("数字记忆", "/memory#", [
    ["contacts", "联系人风格画像", "关系 偏好"],
    ["samples", "回复风格样本与策略", "记忆引擎 学习"],
    ["projects", "关联本地工程", "仓库 项目索引 代码", true],
  ]),
];

// Keep both spaced and compact forms, e.g. "App ID", "AppID" and "app_id".
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().trim();
const compact = (s: string) => s.replace(/[\s_.,，。·:：-]+/g, "");
const segmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("zh-CN", { granularity: "word" }) : null;
const index = catalog.map(({ title, group, target, aliases, developerOnly }) => ({
  link: { title, group, target },
  developerOnly: developerOnly || target.startsWith("/ai-commands"),
  title: compact(normalize(title)),
  search: compact(normalize(title + " " + aliases + " " + group)),
}));

export function searchSettings(query: string, mode: UiMode, includeAll = false, extensions?: SafeAppConfig["extensions"]): SettingLink[] {
  const text = normalize(query);
  if (!text && !includeAll) return [];
  const phrase = compact(text);
  const parts = text.match(/\/ai\b|[a-z0-9]+|[\p{Script=Han}]+/gu) ?? [];
  if (text && !parts.length) return [];
  // Treat spaces as AND. Allow joined terms from different fields, e.g. 微信免打扰.
  const words = parts.flatMap(part =>
    segmenter && /[\p{Script=Han}]/u.test(part) ? Array.from(segmenter.segment(part), s => s.segment) : [part]
  );
  return index.flatMap(({ link, developerOnly, title, search }) => {
    if (developerOnly && mode !== "developer") return [];
    if (!extensions?.bytedance && (link.target.startsWith("/plugins#meego/") || link.target === "/plugins#proposals")) return [];
    if (!words.every(word => search.includes(word))) return [];
    const score = !text ? 0 : title === phrase ? 5 : title.endsWith(phrase) ? 4
      : title.startsWith(phrase) ? 3 : title.includes(phrase) ? 2 : search.includes(phrase) ? 1 : 0;
    return [{ link, score }];
  }).sort((a, b) => b.score - a.score).map(({ link }) => link);
}

let highlight: Animation | undefined;

/** Reveal a field without activating buttons, switching providers or changing values. */
export function focusSetting(id: string) {
  const host = document.getElementById(id);
  if (!host) return;
  for (let node = host.parentElement; node; node = node.parentElement) {
    if (node instanceof HTMLDetailsElement) node.open = true;
  }
  const controls = "input:not([type=hidden]), textarea, select, button, summary";
  const control = host.matches(controls) ? host : host.querySelector<HTMLElement>(controls) ?? host;
  // Disabled inputs cannot receive focus. Keep their own highlight while
  // giving keyboard users an adjacent focus target, without enabling them.
  const target = host.matches(":disabled")
    ? host.closest("details")?.querySelector("summary") ?? host.parentElement ?? host
    : control.matches(":disabled") ? host : control;
  if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  const row = host.closest<HTMLElement>("[data-setting-row]") ?? host;
  row.scrollIntoView({ block: "center", inline: "nearest" });
  highlight?.cancel();
  const ring = { boxShadow: "0 0 0 4px rgb(59 130 246 / 45%)" };
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  highlight = row.animate?.(reduced ? [ring, ring] : [ring, { ...ring, offset: 0.75 }, { boxShadow: "0 0 0 4px transparent" }], 1900);
  if (highlight) highlight.onfinish = () => { highlight = undefined; };
}
