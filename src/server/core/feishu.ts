import * as lark from "@larksuiteoapi/node-sdk";
import type {
  CopilotDraftRecord,
  FeishuConfig,
  FeishuDomain,
  MemoryRecapPayload,
  NotificationEvent,
  Urgency,
} from "../../shared/schemas.js";

export class FeishuAPIError extends Error {
  readonly code: number;
  readonly hint: string;

  constructor(code: number, msg: string, hint = "") {
    super(hint ? `飞书 API 错误 (${code}): ${msg} — ${hint}` : `飞书 API 错误 (${code}): ${msg}`);
    this.name = "FeishuAPIError";
    this.code = code;
    this.hint = hint;
  }
}

const ERROR_HINTS: Record<number, string> = {
  10003: "App ID 无效，请核对飞书开放平台凭证",
  10014: "App Secret 无效，请重新粘贴",
  99991663: "tenant_access_token 无效或过期",
  99991672: "应用缺少权限，请在飞书开放平台开启 im:message / im:message:send_as_bot 并发布版本",
  230001: "receive_id 格式或类型不匹配，请检查接收目标类型（open_id / chat_id）",
  230002: "机器人不在目标群聊中，请先将自建应用机器人拉入该群",
  230013: "机器人对该用户无可用范围权限，请在开发者后台“版本管理与发布”中将自己加入可用范围",
};

function formatLocalTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

function normalizeSdkError(err: unknown): FeishuAPIError {
  if (err instanceof FeishuAPIError) return err;
  const anyErr = err as {
    response?: { data?: { code?: number; msg?: string } };
    code?: number;
    message?: string;
  };
  const code = Number(anyErr?.response?.data?.code ?? anyErr?.code ?? -1);
  const msg = String(anyErr?.response?.data?.msg ?? anyErr?.message ?? err);
  return new FeishuAPIError(code, msg, ERROR_HINTS[code] ?? "");
}

/**
 * Unified Feishu Open Platform self-built app client powered by official @larksuiteoapi/node-sdk.
 * Phase 1 uses tenant_access_token messaging; Phase 2 can directly attach lark.WSClient for card callbacks.
 */
export class FeishuClient {
  private sdkClient: lark.Client | null = null;
  private fingerprint = "";

  constructor(private readonly getConfig: () => FeishuConfig) {}

  isConfigured(): boolean {
    const cfg = this.getConfig();
    return Boolean(cfg.appId && cfg.appSecret);
  }

  canSend(): boolean {
    const cfg = this.getConfig();
    return Boolean(cfg.appId && cfg.appSecret && cfg.receiveId);
  }

  private getClient(): lark.Client {
    const cfg = this.getConfig();
    if (!cfg.appId || !cfg.appSecret) {
      throw new FeishuAPIError(
        0,
        "未配置飞书 App ID 或 App Secret",
        "请先在管理后台「飞书与 AI 配置」填写并保存",
      );
    }

    const nextFingerprint = `${cfg.domain}:${cfg.appId}:${cfg.appSecret}`;
    if (!this.sdkClient || this.fingerprint !== nextFingerprint) {
      this.sdkClient = new lark.Client({
        appId: cfg.appId,
        appSecret: cfg.appSecret,
        appType: lark.AppType.SelfBuild,
        domain: cfg.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
        loggerLevel: lark.LoggerLevel.warn,
      });
      this.fingerprint = nextFingerprint;
    }
    return this.sdkClient;
  }

  async verifyBot(): Promise<{
    ok: boolean;
    botName?: string;
    botOpenId?: string;
    warning?: string;
    error?: string;
  }> {
    try {
      const client = this.getClient();
      const res = (await client.request({
        method: "GET",
        url: "/open-apis/bot/v3/info",
      })) as { code?: number; msg?: string; bot?: { app_name?: string; open_id?: string } };

      if (res.code && res.code !== 0) {
        throw new FeishuAPIError(res.code, res.msg ?? "bot info error", ERROR_HINTS[res.code] ?? "");
      }
      return {
        ok: true,
        botName: res.bot?.app_name ?? "飞书自建应用机器人",
        botOpenId: res.bot?.open_id ?? "",
      };
    } catch (err) {
      const normalized = normalizeSdkError(err);
      return { ok: false, error: normalized.message };
    }
  }

  async listBotChats(): Promise<Array<{ chatId: string; name: string; description: string }>> {
    try {
      const client = this.getClient();
      const res = await client.im.v1.chat.list({
        params: { page_size: 50 },
      });
      if (res.code && res.code !== 0) {
        throw new FeishuAPIError(res.code, res.msg ?? "list chats failed", ERROR_HINTS[res.code] ?? "");
      }
      const items = res.data?.items ?? [];
      return items
        .filter((item): item is typeof item & { chat_id: string } => Boolean(item.chat_id))
        .map((item) => ({
          chatId: item.chat_id,
          name: item.name ?? "(未命名群聊)",
          description: item.description ?? "",
        }));
    } catch (err) {
      throw normalizeSdkError(err);
    }
  }

  async lookupUserOpenId(opts: { email?: string; mobile?: string }): Promise<{
    openId: string;
    email: string;
    mobile: string;
  }> {
    const emails = opts.email?.trim() ? [opts.email.trim()] : undefined;
    const mobiles = opts.mobile?.trim() ? [opts.mobile.trim()] : undefined;
    if (!emails && !mobiles) {
      throw new FeishuAPIError(0, "请填写邮箱或手机号");
    }

    try {
      const client = this.getClient();
      const res = await client.contact.v3.user.batchGetId({
        params: { user_id_type: "open_id" },
        data: {
          ...(emails ? { emails } : {}),
          ...(mobiles ? { mobiles } : {}),
        },
      });
      if (res.code && res.code !== 0) {
        throw new FeishuAPIError(res.code, res.msg ?? "lookup user failed", ERROR_HINTS[res.code] ?? "");
      }
      const match = (res.data?.user_list ?? []).find((u) => Boolean(u.user_id));
      if (!match?.user_id) {
        throw new FeishuAPIError(
          0,
          "未查到对应用户的 open_id",
          "请确认应用已开启 contact:user.id:readonly 权限且该用户在应用可用范围内",
        );
      }
      return {
        openId: match.user_id,
        email: match.email ?? "",
        mobile: match.mobile ?? "",
      };
    } catch (err) {
      throw normalizeSdkError(err);
    }
  }

  async sendCard(
    card: Record<string, unknown>,
    override?: { receiveId?: string; receiveIdType?: FeishuConfig["receiveIdType"] },
  ): Promise<string> {
    const cfg = this.getConfig();
    const receiveId = (override?.receiveId ?? cfg.receiveId).trim();
    const receiveIdType = override?.receiveIdType ?? cfg.receiveIdType;

    if (!receiveId) {
      throw new FeishuAPIError(
        0,
        "未配置接收人/群 ID（receiveId）",
        "请先在管理后台填写 open_id 或 chat_id",
      );
    }

    try {
      const client = this.getClient();
      const res = await client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: {
          receive_id: receiveId,
          msg_type: "interactive",
          content: JSON.stringify(card),
        },
      });
      if (res.code && res.code !== 0) {
        throw new FeishuAPIError(res.code, res.msg ?? "send card failed", ERROR_HINTS[res.code] ?? "");
      }
      return res.data?.message_id ?? "";
    } catch (err) {
      throw normalizeSdkError(err);
    }
  }

  async patchCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    if (!messageId) return;
    try {
      const client = this.getClient();
      const res = await client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      });
      if (res.code && res.code !== 0) {
        throw new FeishuAPIError(
          res.code,
          res.msg ?? "patch card failed",
          ERROR_HINTS[res.code] ?? "",
        );
      }
    } catch (err) {
      throw normalizeSdkError(err);
    }
  }

  /**
   * Build Feishu Card JSON 2.0 interactive draft card for Feishu Copilot.
   * Supports inline editable reply inside a form container + one-click send as user + dismiss + deep link.
   */
  static buildCopilotDraftCard(
    draft: CopilotDraftRecord,
    domain: FeishuDomain = "feishu",
  ): Record<string, unknown> {
    const applinkHost = domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
    const chatLabel = draft.chatType === "p2p" ? "单聊" : `群聊 · ${draft.chatName || "未命名群"}`;
    const isSimulated = draft.feishuMessageId.startsWith("sim_");
    const prefix = isSimulated ? "[模拟] " : "";

    let headerTemplate = "blue";
    let headerTitle = `${prefix}🤖 飞书副驾 · ${draft.senderName || "新消息"}`;
    let statusTag = { text: "待确认", color: "blue" };

    if (draft.status === "sent") {
      headerTemplate = "green";
      headerTitle = `${prefix}✅ 已以本人身份回复 · ${draft.senderName || "消息"}`;
      statusTag = { text: "已发送", color: "green" };
    } else if (draft.status === "sending") {
      headerTemplate = "wathet";
      headerTitle = `${prefix}⏳ 正在通过飞书网页版发送 · ${draft.senderName || "消息"}`;
      statusTag = { text: "发送中", color: "blue" };
    } else if (draft.status === "dismissed") {
      headerTemplate = "grey";
      headerTitle = `${prefix}🙈 已忽略 · ${draft.senderName || "消息"}`;
      statusTag = { text: "已忽略", color: "neutral" };
    } else if (draft.status === "failed") {
      headerTemplate = "red";
      headerTitle = `${prefix}❌ 回复发送失败 · ${draft.senderName || "消息"}`;
      statusTag = { text: "发送失败", color: "red" };
    } else if (draft.urgency === "high") {
      const isDirectMention = draft.aiReason.includes("[@我");
      const isMentionAll = draft.aiReason.includes("[@所有人");
      headerTemplate = "red";
      headerTitle = isDirectMention
        ? `${prefix}🔔 @我 · ${draft.senderName || "新消息"}`
        : isMentionAll
          ? `${prefix}📢 @所有人 · ${draft.senderName || "新消息"}`
          : `${prefix}🔴 紧急飞书消息 · ${draft.senderName || "新消息"}`;
      statusTag = {
        text: isDirectMention ? "@我必达" : isMentionAll ? "@所有人" : "高优先级",
        color: "red",
      };
    } else if (draft.urgency === "low") {
      headerTemplate = "wathet";
      statusTag = { text: "低优先", color: "neutral" };
    }

    const bodyElements: Array<Record<string, unknown>> = [];

    const summaryLines = [
      `**会话：** ${chatLabel}　**发送人：** ${draft.senderName || "未知"}`,
      ...(draft.aiSummary ? [`**AI 摘要：** ${draft.aiSummary}`] : []),
      `**原消息：** ${draft.originalText.slice(0, 400)}`,
      ...(draft.aiReason ? [`<font color='grey'>研判依据：${draft.aiReason}</font>`] : []),
    ];

    bodyElements.push({
      tag: "markdown",
      content: summaryLines.join("\n"),
    });

    if (draft.status === "pending" || draft.status === "failed") {
      if (draft.status === "failed" && draft.errorMessage) {
        bodyElements.push({
          tag: "markdown",
          content: `<font color='red'>上次失败原因：${draft.errorMessage}</font>`,
        });
      }

      const formRev = draft.updatedAt.replace(/\D/g, "").slice(-6) || "0";
      bodyElements.push({
        tag: "form",
        name: `copilot_form_${draft.id}_${formRev}`,
        vertical_spacing: "8px",
        elements: [
          {
            tag: "input",
            name: "reply_text",
            required: true,
            input_type: "multiline_text",
            rows: 3,
            width: "fill",
            label: { tag: "plain_text", content: "建议回复（可编辑后确认发送）" },
            placeholder: { tag: "plain_text", content: "输入要以本人身份回复的内容..." },
            default_value: draft.editedReply || draft.suggestedReply,
          },
          {
            tag: "button",
            name: `btn_send_${draft.id}`,
            form_action_type: "submit",
            type: "primary_filled",
            width: "fill",
            text: {
              tag: "plain_text",
              content: isSimulated ? "✅ 确认发送（演练回调）" : "✅ 确认以本人身份发送",
            },
          },
        ],
      });

      // Quick one-click tone rewrite row
      bodyElements.push({
        tag: "column_set",
        flex_mode: "trisect",
        horizontal_spacing: "6px",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "button",
                type: "default",
                size: "small",
                width: "fill",
                text: { tag: "plain_text", content: "⚡ 更简短" },
                behaviors: [
                  {
                    type: "callback",
                    value: { action: "rewrite", style: "concise", draftId: String(draft.id) },
                  },
                ],
              },
            ],
          },
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "button",
                type: "default",
                size: "small",
                width: "fill",
                text: { tag: "plain_text", content: "🤝 更委婉" },
                behaviors: [
                  {
                    type: "callback",
                    value: { action: "rewrite", style: "polite", draftId: String(draft.id) },
                  },
                ],
              },
            ],
          },
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "button",
                type: "default",
                size: "small",
                width: "fill",
                text: { tag: "plain_text", content: "⏰ 稍后处理" },
                behaviors: [
                  {
                    type: "callback",
                    value: { action: "rewrite", style: "defer", draftId: String(draft.id) },
                  },
                ],
              },
            ],
          },
        ],
      });

      const actionColumns: Array<Record<string, unknown>> = [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            {
              tag: "button",
              type: "default",
              width: "fill",
              text: { tag: "plain_text", content: "🔍 查本地工程" },
              behaviors: [
                {
                  type: "callback",
                  value: { action: "investigate", draftId: String(draft.id) },
                },
              ],
            },
          ],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            {
              tag: "button",
              type: "default",
              width: "fill",
              text: { tag: "plain_text", content: "🙈 忽略此条" },
              behaviors: [
                {
                  type: "callback",
                  value: { action: "dismiss", draftId: String(draft.id) },
                },
              ],
            },
          ],
        },
      ];

      if (draft.chatId.startsWith("oc_")) {
        actionColumns.push({
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            {
              tag: "button",
              type: "default",
              width: "fill",
              text: { tag: "plain_text", content: "打开原对话" },
              behaviors: [
                {
                  type: "open_url",
                  default_url: `https://${applinkHost}/client/chat/open?openChatId=${encodeURIComponent(draft.chatId)}`,
                  pc_url: "",
                  ios_url: "",
                  android_url: "",
                },
              ],
            },
          ],
        });
      }

      bodyElements.push({
        tag: "column_set",
        flex_mode: "bisect",
        horizontal_spacing: "8px",
        columns: actionColumns,
      });
    } else if (draft.status === "sending") {
      const pendingText = draft.editedReply || draft.suggestedReply;
      bodyElements.push({
        tag: "markdown",
        content:
          `**待发送内容：**\n> ${pendingText.replace(/\n/g, "\n> ")}\n` +
          "<font color='grey'>正在通过本机飞书网页版以本人身份发送，完成后卡片会自动变为绿色……</font>",
      });
    } else if (draft.status === "sent") {
      const sentText = draft.editedReply || draft.suggestedReply;
      const isWebReply = draft.replyMessageId.startsWith("web_");
      const isWebFilled = draft.replyMessageId.startsWith("web_fill_");
      bodyElements.push({
        tag: "markdown",
        content:
          `**${isWebFilled ? "已填入网页版输入框" : "已发送内容"}：**\n> ${sentText.replace(/\n/g, "\n> ")}\n` +
          (isSimulated
            ? "<font color='grey'>（模拟演练：已验证飞书卡片回调闭环，未向外部真实会话发送）</font>"
            : isWebFilled
              ? "<font color='grey'>（已通过飞书网页版填入原对话输入框，请切换窗口核对后回车发出）</font>"
              : isWebReply
                ? "<font color='grey'>（已通过本机飞书网页版以本人身份发出）</font>"
                : `<font color='grey'>回复消息 ID：${draft.replyMessageId || "-"}</font>`),
      });
      if (draft.chatId.startsWith("oc_")) {
        bodyElements.push({
          tag: "button",
          type: "default",
          text: { tag: "plain_text", content: "打开原对话" },
          behaviors: [
            {
              type: "open_url",
              default_url: `https://${applinkHost}/client/chat/open?openChatId=${encodeURIComponent(draft.chatId)}`,
              pc_url: "",
              ios_url: "",
              android_url: "",
            },
          ],
        });
      }
    } else if (draft.status === "dismissed") {
      bodyElements.push({
        tag: "markdown",
        content: "<font color='grey'>已标记为忽略，无需回复。</font>",
      });
    }

    bodyElements.push({
      tag: "markdown",
      content: `<font color='grey'>CyberStar 飞书副驾 · 草稿 #${draft.id} · ${formatLocalTime(draft.messageCreatedAt)}</font>`,
    });

    return {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: "default",
      },
      header: {
        template: headerTemplate,
        title: { tag: "plain_text", content: headerTitle },
        subtitle: { tag: "plain_text", content: chatLabel },
        text_tag_list: [
          {
            tag: "text_tag",
            text: { tag: "plain_text", content: statusTag.text },
            color: statusTag.color,
          },
        ],
      },
      body: {
        direction: "vertical",
        padding: "12px 12px 16px 12px",
        vertical_spacing: "10px",
        elements: bodyElements,
      },
    };
  }

  /**
   * Build Feishu Card JSON 2.0 batched digest card for low-urgency unread messages.
   */
  static buildCopilotDigestCard(
    drafts: CopilotDraftRecord[],
    opts: { consoleUrl?: string; dismissed?: boolean } = {},
  ): Record<string, unknown> {
    const dismissed = Boolean(opts.dismissed);
    const consoleUrl = opts.consoleUrl || "http://127.0.0.1:8787";
    const lines = drafts.slice(0, 15).map((d, idx) => {
      const scope = d.chatType === "p2p" ? "单聊" : d.chatName || "群聊";
      const summary = (d.aiSummary || d.originalText).replace(/\s+/g, " ").trim().slice(0, 68);
      return `**${idx + 1}. [${scope}] ${d.senderName || "未知"}**\n${summary}`;
    });

    if (drafts.length > 15) {
      lines.push(`<font color='grey'>…… 另有 ${drafts.length - 15} 条，可在管理后台查看全部</font>`);
    }

    const bodyElements: Array<Record<string, unknown>> = [
      {
        tag: "markdown",
        content: lines.join("\n\n") || "<font color='grey'>当前无待汇总低优消息。</font>",
      },
    ];

    if (dismissed) {
      bodyElements.push({
        tag: "markdown",
        content: "<font color='grey'>✅ 本批低优未读汇总已全部标记为已阅忽略。</font>",
      });
    } else if (drafts.length > 0) {
      bodyElements.push({
        tag: "column_set",
        flex_mode: "bisect",
        horizontal_spacing: "8px",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "button",
                type: "primary_filled",
                width: "fill",
                text: { tag: "plain_text", content: "✅ 全部标记已阅忽略" },
                behaviors: [
                  {
                    type: "callback",
                    value: {
                      action: "dismiss_digest",
                      draftIds: drafts.map((d) => d.id).join(","),
                    },
                  },
                ],
              },
            ],
          },
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "button",
                type: "default",
                width: "fill",
                text: { tag: "plain_text", content: "打开后台逐条回复" },
                behaviors: [
                  {
                    type: "open_url",
                    default_url: consoleUrl,
                    pc_url: consoleUrl,
                    ios_url: "",
                    android_url: "",
                  },
                ],
              },
            ],
          },
        ],
      });
    }

    bodyElements.push({
      tag: "markdown",
      content: `<font color='grey'>CyberStar 飞书低优防打扰汇总 · ${formatLocalTime(new Date().toISOString())}</font>`,
    });

    return {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: "default",
      },
      header: {
        template: dismissed ? "grey" : "indigo",
        title: {
          tag: "plain_text",
          content: dismissed
            ? `✅ 飞书低优未读汇总已处理（${drafts.length} 条）`
            : `📬 飞书低优未读汇总（共 ${drafts.length} 条）`,
        },
        subtitle: {
          tag: "plain_text",
          content: "自动折叠低优群聊/普通通知，不打断专注工作",
        },
        text_tag_list: [
          {
            tag: "text_tag",
            text: { tag: "plain_text", content: dismissed ? "已处理" : "防打扰汇总" },
            color: dismissed ? "neutral" : "indigo",
          },
        ],
      },
      body: {
        direction: "vertical",
        padding: "12px 12px 16px 12px",
        vertical_spacing: "10px",
        elements: bodyElements,
      },
    };
  }

  static buildNotificationCard(
    event: NotificationEvent,
    opts: {
      urgency?: Urgency;
      aiSummary?: string;
      displayBody?: string;
      reason?: string;
    } = {},
  ): Record<string, unknown> {
    const urgency = opts.urgency ?? "normal";
    const headerConfig: Record<Urgency, { template: string; title: string }> = {
      high: { template: "red", title: "🔴 重要微信提醒" },
      normal: { template: "blue", title: "💬 微信消息提醒" },
      low: { template: "grey", title: "📩 微信通知" },
    };
    const { template, title } = headerConfig[urgency];
    const headerTitle = event.source === "simulator" ? `[模拟测试] ${title}` : title;

    const senderLine =
      event.subtitle && event.subtitle !== event.sender
        ? `**来自：** ${event.sender}（${event.subtitle}）`
        : `**来自：** ${event.sender}`;

    const lines = [senderLine];
    if (opts.aiSummary) {
      lines.push(`**AI 摘要：** ${opts.aiSummary}`);
    }
    lines.push(`**内容：** ${opts.displayBody || event.body}`);

    return {
      config: { wide_screen_mode: true },
      header: {
        template,
        title: { tag: "plain_text", content: headerTitle },
      },
      elements: [
        {
          tag: "div",
          text: {
            tag: "lark_md",
            content: lines.join("\n"),
          },
        },
        { tag: "hr" },
        {
          tag: "note",
          elements: [
            {
              tag: "plain_text",
              content:
                `CyberStar · ${formatLocalTime(event.receivedAt)}` +
                (opts.reason ? ` · ${opts.reason}` : ""),
            },
          ],
        },
      ],
    };
  }

  static buildMemoryRecapCard(
    recap: MemoryRecapPayload,
    opts: { consoleUrl?: string } = {},
  ): Record<string, unknown> {
    const elements: Array<Record<string, unknown>> = [];

    elements.push({
      tag: "markdown",
      content:
        `**今日数字足迹：** 发出回复 **${recap.todaySentReplies}** 条 · 新建草稿 **${recap.todayDraftsCreated}** 条 · 待确认 **${recap.pendingDrafts}** 条\n` +
        `**记忆沉淀：** 今日新增记忆 **${recap.todayMemoriesAdded}** 条 · 学习回复样本 **${recap.todaySamplesLearned}** 条`,
    });

    elements.push({ tag: "hr" });

    if (recap.openCommitments.length === 0) {
      elements.push({
        tag: "markdown",
        content: "✅ **未闭环承诺与待办：** 当前全部清零，今天收尾很干净！",
      });
    } else {
      const lines = recap.openCommitments.slice(0, 8).map((m, idx) => {
        const icon = m.importance === "high" ? "🔴" : "📌";
        const who = m.contactName ? `（${m.contactName}）` : "";
        const due = m.dueText ? ` · ⏰ ${m.dueText}` : "";
        return `${idx + 1}. ${icon} **${m.title}**${who}${due}`;
      });
      elements.push({
        tag: "markdown",
        content: `**未闭环承诺与待办（共 ${recap.openCommitments.length} 项）：**\n${lines.join("\n")}`,
      });
    }

    if (recap.recentContacts.length > 0) {
      const contactLine = recap.recentContacts
        .slice(0, 5)
        .map((c) => `${c.contactName}(${c.sampleCount}样本)`)
        .join(" · ");
      elements.push({
        tag: "markdown",
        content: `<font color='grey'>近期风格画像：${contactLine}</font>`,
      });
    }

    if (opts.consoleUrl) {
      elements.push({
        tag: "button",
        text: { tag: "plain_text", content: "打开 CyberStar 数字记忆库" },
        type: "primary",
        size: "small",
        behaviors: [{ type: "open_url", default_url: opts.consoleUrl }],
      });
    }

    elements.push({
      tag: "markdown",
      content: `<font color='grey'>CyberStar 个人数字星体 · ${recap.dateLabel} 每日星图复盘</font>`,
    });

    return {
      schema: "2.0",
      config: { wide_screen_mode: true },
      header: {
        template: recap.openCommitments.length > 0 ? "indigo" : "green",
        title: {
          tag: "plain_text",
          content: `✨ CyberStar 今日星图复盘 · ${recap.dateLabel}`,
        },
        text_tag_list: [
          {
            tag: "text_tag",
            text: {
              tag: "plain_text",
              content:
                recap.openCommitments.length > 0
                  ? `${recap.openCommitments.length} 项待闭环`
                  : "全部已清零",
            },
            color: recap.openCommitments.length > 0 ? "orange" : "green",
          },
        ],
      },
      body: { elements },
    };
  }

  async sendNotification(
    event: NotificationEvent,
    opts: {
      urgency?: Urgency;
      aiSummary?: string;
      displayBody?: string;
      reason?: string;
    } = {},
  ): Promise<string> {
    const card = FeishuClient.buildNotificationCard(event, opts);
    return this.sendCard(card);
  }

  async sendTestMessage(): Promise<string> {
    const card = {
      config: { wide_screen_mode: true },
      header: {
        template: "green",
        title: { tag: "plain_text", content: "✅ CyberStar 飞书通道连通测试成功" },
      },
      elements: [
        {
          tag: "div",
          text: {
            tag: "lark_md",
            content:
              "你好！这是来自 **CyberStar 个人数字助理** 的测试卡片。\n" +
              "飞书开放平台自建应用凭证与接收通道配置正常，现在你可以放心开启 **Mac 微信通知监听** 或继续扩展二期插件。",
          },
        },
        {
          tag: "note",
          elements: [
            {
              tag: "plain_text",
              content: `发送时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`,
            },
          ],
        },
      ],
    };
    return this.sendCard(card);
  }
}
