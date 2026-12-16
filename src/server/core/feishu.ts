import * as lark from "@larksuiteoapi/node-sdk";
import {
  getFeishuReactionPreset,
  type AiCommandRecord,
  type CopilotDraftRecord,
  type FeishuConfig,
  type FeishuDomain,
  type MemoryRecapPayload,
  type MemoryRecord,
  type MorningBriefingPayload,
  type NotificationEvent,
  type Urgency,
} from "../../shared/schemas.js";
import { formatBriefingEventLines } from "./calendarHelper.js";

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
    code?: number | string;
    message?: string;
  };
  const rawCode = Number(anyErr?.response?.data?.code ?? anyErr?.code ?? -1);
  const code = Number.isFinite(rawCode) ? rawCode : -1;
  const msg = String(anyErr?.response?.data?.msg ?? anyErr?.message ?? err);
  return new FeishuAPIError(code, msg, ERROR_HINTS[code] ?? "");
}

// Configure a finite HTTP timeout on the official Lark SDK default axios instance so calls never hang forever
const larkHttpDefaults = (
  lark.defaultHttpInstance as unknown as { defaults?: { timeout?: number } } | undefined
)?.defaults;
if (larkHttpDefaults && (!larkHttpDefaults.timeout || larkHttpDefaults.timeout <= 0)) {
  larkHttpDefaults.timeout = 15_000;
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
      const sentPreset = draft.reactionSent ? getFeishuReactionPreset(draft.reactionSent) : null;
      headerTemplate = "green";
      headerTitle = sentPreset
        ? `${prefix}✅ 已表情回复 ${sentPreset.emoji} · ${draft.senderName || "消息"}`
        : `${prefix}✅ 已以本人身份回复 · ${draft.senderName || "消息"}`;
      statusTag = { text: sentPreset ? "已表情回复" : "已发送", color: "green" };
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
    } else if (draft.aiReason.includes("表情捞回]")) {
      headerTemplate = "indigo";
      headerTitle = `${prefix}⌨️ 表情捞回 · ${draft.senderName || "已读消息"}`;
      statusTag = { text: "表情捞回", color: "indigo" };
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

      const suggestedReactionPreset = draft.suggestedReaction
        ? getFeishuReactionPreset(draft.suggestedReaction)
        : null;
      if (suggestedReactionPreset) {
        bodyElements.push({
          tag: "button",
          type: "primary",
          width: "fill",
          text: {
            tag: "plain_text",
            content: `${suggestedReactionPreset.emoji} 推荐直接表情回复：${suggestedReactionPreset.label}（${suggestedReactionPreset.emojiType}）`,
          },
          behaviors: [
            {
              type: "callback",
              value: {
                action: "react",
                emojiType: suggestedReactionPreset.emojiType,
                draftId: String(draft.id),
              },
            },
          ],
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

      // Quick one-click emoji reaction row (3 high-frequency Feishu reactions, deduplicated against recommended)
      const quickPool = ["THUMBSUP", "Get", "OK", "OnIt", "THANKS"];
      const quickReactions = quickPool
        .filter((code) => code !== suggestedReactionPreset?.emojiType)
        .slice(0, 3)
        .map((code) => getFeishuReactionPreset(code))
        .filter((p): p is NonNullable<typeof p> => Boolean(p));

      if (quickReactions.length > 0) {
        bodyElements.push({
          tag: "column_set",
          flex_mode: "trisect",
          horizontal_spacing: "6px",
          columns: quickReactions.map((p) => ({
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "button",
                type: "default",
                size: "small",
                width: "fill",
                text: { tag: "plain_text", content: `${p.emoji} ${p.label}` },
                behaviors: [
                  {
                    type: "callback",
                    value: {
                      action: "react",
                      emojiType: p.emojiType,
                      draftId: String(draft.id),
                    },
                  },
                ],
              },
            ],
          })),
        });
      }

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
        flex_mode: actionColumns.length >= 3 ? "trisect" : "bisect",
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
      const sentPreset = draft.reactionSent ? getFeishuReactionPreset(draft.reactionSent) : null;
      if (sentPreset || draft.reactionSent) {
        const label = sentPreset
          ? `${sentPreset.emoji} ${sentPreset.label}（\`${sentPreset.emojiType}\`）`
          : `\`${draft.reactionSent}\``;
        bodyElements.push({
          tag: "markdown",
          content:
            `**已添加表情回复：** ${label}\n` +
            (isSimulated
              ? "<font color='grey'>（模拟演练：已验证飞书表情回复回调闭环，未向外部真实消息添加表情）</font>"
              : "<font color='grey'>（已通过飞书用户态 OpenAPI 直接在原消息下添加本人表情回复）</font>"),
        });
      } else {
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
      }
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
    const shownDrafts = drafts.slice(0, 15);
    const lines = shownDrafts.map((d, idx) => {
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
                      draftIds: shownDrafts.map((d) => d.id).join(","),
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

  private static buildInteractiveCommitmentElements(
    openCommitments: MemoryRecord[],
    cardKind: "recap" | "morning",
    maxInteractive = 6,
  ): Array<Record<string, unknown>> {
    const els: Array<Record<string, unknown>> = [];
    if (openCommitments.length === 0) {
      els.push({
        tag: "markdown",
        content:
          cardKind === "morning"
            ? "✅ **未闭环承诺与待办：** 当前全部清零，今天可以轻装推进重点工作！"
            : "✅ **未闭环承诺与待办：** 当前全部清零，今天收尾很干净！",
      });
      return els;
    }

    els.push({
      tag: "markdown",
      content:
        `**未闭环承诺与待办（共 ${openCommitments.length} 项）：**\n` +
        "<font color='grey'>点击下方按钮即可在飞书内直接闭环或顺延至明天提醒</font>",
    });

    const interactive = openCommitments.slice(0, maxInteractive);
    interactive.forEach((m, idx) => {
      const icon = m.importance === "high" ? "🔴" : "📌";
      const who = m.contactName ? `（${m.contactName}）` : "";
      const due = m.dueText ? ` · ⏰ ${m.dueText}` : "";
      els.push({
        tag: "markdown",
        content: `${idx + 1}. ${icon} **${m.title}**${who}${due}`,
      });
      els.push({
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
                type: "primary",
                size: "small",
                width: "fill",
                text: { tag: "plain_text", content: "✅ 标记已完成" },
                behaviors: [
                  {
                    type: "callback",
                    value: {
                      action: "memory_mark_done",
                      memoryId: String(m.id),
                      cardKind,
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
                size: "small",
                width: "fill",
                text: { tag: "plain_text", content: "⏰ 明天再提醒" },
                behaviors: [
                  {
                    type: "callback",
                    value: {
                      action: "memory_snooze_tomorrow",
                      memoryId: String(m.id),
                      cardKind,
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
    });

    if (openCommitments.length > maxInteractive) {
      const rest = openCommitments.slice(maxInteractive, maxInteractive + 4);
      const restLines = rest.map((m, idx) => {
        const who = m.contactName ? `（${m.contactName}）` : "";
        return `${maxInteractive + idx + 1}. ${m.title}${who}`;
      });
      if (openCommitments.length > maxInteractive + 4) {
        restLines.push(`…… 另有 ${openCommitments.length - maxInteractive - 4} 项，请在后台查看`);
      }
      els.push({
        tag: "markdown",
        content: `<font color='grey'>其余待办：\n${restLines.join("\n")}</font>`,
      });
    }

    return els;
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
    elements.push(...FeishuClient.buildInteractiveCommitmentElements(recap.openCommitments, "recap"));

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
        type: "default",
        size: "small",
        behaviors: [
          {
            type: "open_url",
            default_url: opts.consoleUrl,
            pc_url: opts.consoleUrl,
            ios_url: "",
            android_url: "",
          },
        ],
      });
    }

    elements.push({
      tag: "markdown",
      content: `<font color='grey'>CyberStar 个人数字星体 · ${recap.dateLabel} 每日星图复盘</font>`,
    });

    return {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: "default",
      },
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
      body: {
        direction: "vertical",
        padding: "12px 12px 16px 12px",
        vertical_spacing: "10px",
        elements,
      },
    };
  }

  /**
   * Build Feishu Card JSON 2.0 Morning Briefing card combining today's Feishu calendar events,
   * pending copilot drafts, and interactive open commitments that can be closed/snoozed in-place.
   */
  static buildMorningBriefingCard(
    briefing: MorningBriefingPayload,
    opts: { consoleUrl?: string } = {},
  ): Record<string, unknown> {
    const elements: Array<Record<string, unknown>> = [];
    const dm = briefing.dateLabel.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const briefingDate = dm
      ? new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), 9, 0, 0, 0)
      : new Date();
    const eventLines = briefing.calendarConnected
      ? formatBriefingEventLines(briefing.todayEvents, briefingDate)
      : [];

    const summaryParts = [
      `待确认草稿 **${briefing.pendingDrafts}** 条`,
      `未闭环待办 **${briefing.openCommitments.length}** 项`,
    ];
    if (briefing.calendarConnected) {
      summaryParts.push(`今日日程 **${eventLines.length}** 场`);
    }
    elements.push({
      tag: "markdown",
      content: `**早安概览：** ${summaryParts.join(" · ")}`,
    });

    elements.push({ tag: "hr" });

    if (briefing.calendarConnected) {
      if (eventLines.length > 0) {
        elements.push({
          tag: "markdown",
          content: `**📅 今日飞书日程：**\n${eventLines.join("\n")}`,
        });
      } else {
        elements.push({
          tag: "markdown",
          content: "**📅 今日飞书日程：** 暂无已安排会议，整块专注时间充足。",
        });
      }
    } else {
      elements.push({
        tag: "markdown",
        content:
          "<font color='grey'>📅 飞书日历未授权：在「飞书副驾」完成日历只读授权后，晨报会自动附带今日会议与空闲时段</font>",
      });
    }

    elements.push({ tag: "hr" });
    elements.push(
      ...FeishuClient.buildInteractiveCommitmentElements(briefing.openCommitments, "morning"),
    );

    if (opts.consoleUrl) {
      elements.push({
        tag: "button",
        text: { tag: "plain_text", content: "打开 CyberStar 控制台" },
        type: "default",
        size: "small",
        behaviors: [
          {
            type: "open_url",
            default_url: opts.consoleUrl,
            pc_url: opts.consoleUrl,
            ios_url: "",
            android_url: "",
          },
        ],
      });
    }

    elements.push({
      tag: "markdown",
      content: `<font color='grey'>CyberStar 每日待办晨报 · ${briefing.dateLabel}（${briefing.weekdayLabel}）</font>`,
    });

    const hasOpen = briefing.openCommitments.length > 0;
    return {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: "default",
      },
      header: {
        template: hasOpen ? "turquoise" : "green",
        title: {
          tag: "plain_text",
          content: `☀️ CyberStar 今日待办晨报 · ${briefing.dateLabel}（${briefing.weekdayLabel}）`,
        },
        text_tag_list: [
          {
            tag: "text_tag",
            text: {
              tag: "plain_text",
              content: hasOpen ? `${briefing.openCommitments.length} 项待办` : "待办已清零",
            },
            color: hasOpen ? "orange" : "green",
          },
        ],
      },
      body: {
        direction: "vertical",
        padding: "12px 12px 16px 12px",
        vertical_spacing: "10px",
        elements,
      },
    };
  }

  /**
   * Build Feishu Card JSON 2.0 interactive card for /ai coding & engineering commands.
   * Supports progress status, diff review, editable commit confirmation, local commit, push, revert,
   * cancellation, retry, and optional one-click reply back to the original Feishu chat.
   */
  static buildAiCommandCard(
    cmd: AiCommandRecord,
    domain: FeishuDomain = "feishu",
  ): Record<string, unknown> {
    const applinkHost = domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
    const engineLabel: Record<string, string> = {
      codex_cli: "Codex CLI",
      agy_cli: "Antigravity CLI",
      openai_tools: "OpenAI Tools",
    };

    let headerTemplate = "blue";
    let headerTitle = `🛠️ CyberStar /ai · 任务 #${cmd.id}`;
    let statusTag = { text: "执行中", color: "blue" };

    if (cmd.status === "queued") {
      headerTemplate = "wathet";
      headerTitle = `⏳ CyberStar /ai 排队中 · #${cmd.id}`;
      statusTag = { text: "排队中", color: "blue" };
    } else if (cmd.status === "running") {
      headerTemplate = "blue";
      headerTitle = `🛠️ CyberStar /ai 处理中 · #${cmd.id}`;
      statusTag = { text: "执行中", color: "blue" };
    } else if (cmd.status === "awaiting_confirm") {
      headerTemplate = "orange";
      headerTitle = `📝 代码已修改 · 待确认提交 #${cmd.id}`;
      statusTag = { text: "待确认提交", color: "orange" };
    } else if (cmd.status === "committing") {
      headerTemplate = "wathet";
      headerTitle = `⏳ 正在提交代码 · #${cmd.id}`;
      statusTag = { text: "提交中", color: "blue" };
    } else if (cmd.status === "committed") {
      headerTemplate = "green";
      headerTitle = cmd.pushed
        ? `✅ 已提交并推送 · #${cmd.id}`
        : `✅ 已本地提交 · #${cmd.id}`;
      statusTag = { text: cmd.pushed ? "已推送" : "已本地提交", color: "green" };
    } else if (cmd.status === "completed") {
      headerTemplate = "green";
      headerTitle = `✨ CyberStar /ai 已完成 · #${cmd.id}`;
      statusTag = { text: "已完成", color: "green" };
    } else if (cmd.status === "reverted") {
      headerTemplate = "grey";
      headerTitle = `↩️ 已撤销改动 · #${cmd.id}`;
      statusTag = { text: "已撤销", color: "neutral" };
    } else if (cmd.status === "cancelled") {
      headerTemplate = "grey";
      headerTitle = `⏹️ 已取消任务 · #${cmd.id}`;
      statusTag = { text: "已取消", color: "neutral" };
    } else if (cmd.status === "failed") {
      headerTemplate = "red";
      headerTitle = `❌ /ai 执行失败 · #${cmd.id}`;
      statusTag = { text: "失败", color: "red" };
    }

    const subtitleParts = [
      cmd.projectName
        ? `${cmd.projectName}${cmd.vcsBranch ? ` (${cmd.vcsBranch})` : ""}`
        : "自动匹配本地工程",
      engineLabel[cmd.engine] ?? cmd.engine,
      cmd.linkedDraftId ? `关联草稿 #${cmd.linkedDraftId}` : "",
    ].filter(Boolean);

    const elements: Array<Record<string, unknown>> = [];

    const sourceLabel = cmd.isBotDm
      ? "机器人私聊"
      : cmd.chatType === "group"
        ? `群聊 · ${cmd.chatName || "未命名群"}`
        : `单聊 · ${cmd.chatName || "会话"}`;

    const metaLines = [
      `**指令：** ${cmd.instruction.slice(0, 360)}`,
      `**来源：** ${sourceLabel}` +
        (cmd.linkedDraftId ? `　**关联：** 草稿 #${cmd.linkedDraftId}（${cmd.linkedChatName || cmd.linkedSenderName || "上下文"}）` : ""),
    ];
    if (cmd.projectName) {
      const vcsTag =
        cmd.vcsType === "git"
          ? `Git · ${cmd.vcsBranch || "HEAD"}`
          : cmd.vcsType === "svn"
            ? "SVN"
            : "普通目录";
      metaLines.push(`**工程：** \`${cmd.projectName}\`（${vcsTag}）`);
    }
    elements.push({
      tag: "markdown",
      content: metaLines.join("\n"),
    });

    if (cmd.status === "queued" || cmd.status === "running") {
      elements.push({
        tag: "markdown",
        content:
          cmd.status === "queued"
            ? "<font color='grey'>⏳ 正在等待前一个 /ai 任务完成后自动执行……</font>"
            : `<font color='grey'>⚙️ 正在调用 **${engineLabel[cmd.engine] ?? cmd.engine}** 排查问题、修改代码并验证，完成后将自动更新此卡片……</font>`,
      });
      elements.push({
        tag: "button",
        type: "default",
        size: "small",
        text: { tag: "plain_text", content: "🛑 取消任务" },
        behaviors: [
          {
            type: "callback",
            value: { action: "ai_cmd_cancel", commandId: String(cmd.id) },
          },
        ],
      });
    } else if (cmd.status === "committing") {
      elements.push({
        tag: "markdown",
        content:
          `**提交信息：** ${cmd.commitMessage}\n` +
          "<font color='grey'>⏳ 正在执行版本控制提交，完成后将自动更新此卡片……</font>",
      });
    } else {
      const detailLines: string[] = [];
      if (cmd.summary) detailLines.push(`**结论：** ${cmd.summary}`);
      if (cmd.analysis) detailLines.push(`**说明：**\n${cmd.analysis.slice(0, 1200)}`);
      if (cmd.verification) detailLines.push(`**验证：** ${cmd.verification.slice(0, 400)}`);
      if (cmd.commitHash) {
        detailLines.push(
          `**提交版本：** \`${cmd.commitHash}\`（${cmd.pushed ? "已推送远端" : "仅本地提交"}）`,
        );
      }
      if (cmd.commitMessage && cmd.status === "committed") {
        detailLines.push(`**提交信息：** ${cmd.commitMessage}`);
      }
      if (cmd.errorMessage) {
        detailLines.push(`<font color='red'>**异常：** ${cmd.errorMessage.slice(0, 400)}</font>`);
      }
      if (detailLines.length > 0) {
        elements.push({
          tag: "markdown",
          content: detailLines.join("\n"),
        });
      }

      if (cmd.changedFiles.length > 0) {
        const fileList = cmd.changedFiles
          .slice(0, 12)
          .map(
            (f) =>
              `- \`${f.status}\` ${f.relPath}${f.wasPreExistingDirty ? " *(原已有改动)*" : ""}`,
          )
          .join("\n");
        const more =
          cmd.changedFiles.length > 12 ? `\n… 另有 ${cmd.changedFiles.length - 12} 个文件` : "";
        elements.push({
          tag: "markdown",
          content: `**本次改动文件（${cmd.changedFiles.length} 个）：**\n${fileList}${more}`,
        });
      }

      if (cmd.diffPreview && (cmd.status === "awaiting_confirm" || cmd.status === "failed")) {
        const safeDiff = cmd.diffPreview.replace(/```/g, "'''").slice(0, 1400);
        const truncated = cmd.diffPreview.length > 1400 ? "\n…（Diff 较长，完整内容可在 CyberStar 后台查看）" : "";
        elements.push({
          tag: "markdown",
          content: `**Diff 预览：**\n\`\`\`diff\n${safeDiff}\n\`\`\`${truncated}`,
        });
      }

      const formRev = cmd.updatedAt.replace(/\D/g, "").slice(-6) || "0";

      // Interactive actions for awaiting_confirm
      if (cmd.status === "awaiting_confirm" && cmd.changedFiles.length > 0) {
        if (cmd.vcsType !== "none") {
          elements.push({
            tag: "form",
            name: `aicmd_commit_form_${cmd.id}_${formRev}`,
            vertical_spacing: "8px",
            elements: [
              {
                tag: "input",
                name: "commit_message",
                required: true,
                input_type: "multiline_text",
                rows: 2,
                width: "fill",
                label: { tag: "plain_text", content: "Commit Message（可编辑后确认提交）" },
                placeholder: { tag: "plain_text", content: "输入提交说明..." },
                default_value: cmd.commitMessage || `fix: ${cmd.summary.slice(0, 60)}`,
              },
              {
                tag: "button",
                name: `btn_aicmd_commit_${cmd.id}`,
                form_action_type: "submit",
                type: "primary_filled",
                width: "fill",
                text: {
                  tag: "plain_text",
                  content:
                    cmd.vcsType === "svn"
                      ? "✅ 确认 SVN Commit"
                      : "✅ 确认 Commit 并 Push",
                },
              },
            ],
          });
        }

        const secondaryCols: Array<Record<string, unknown>> = [];
        if (cmd.vcsType === "git") {
          secondaryCols.push({
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "button",
                type: "default",
                width: "fill",
                text: { tag: "plain_text", content: "📦 仅本地 Commit" },
                behaviors: [
                  {
                    type: "callback",
                    value: { action: "ai_cmd_commit_local", commandId: String(cmd.id) },
                  },
                ],
              },
            ],
          });
        }
        secondaryCols.push({
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            {
              tag: "button",
              type: "danger",
              width: "fill",
              text: { tag: "plain_text", content: "↩️ 撤销本次改动" },
              behaviors: [
                {
                  type: "callback",
                  value: { action: "ai_cmd_revert", commandId: String(cmd.id) },
                },
              ],
            },
          ],
        });
        elements.push({
          tag: "column_set",
          flex_mode: "bisect",
          horizontal_spacing: "8px",
          columns: secondaryCols,
        });
      }

      // Push button if committed locally in Git and not yet pushed
      if (cmd.status === "committed" && cmd.vcsType === "git" && !cmd.pushed) {
        elements.push({
          tag: "button",
          type: "primary",
          width: "fill",
          text: { tag: "plain_text", content: "🚀 推送到远端 (git push)" },
          behaviors: [
            {
              type: "callback",
              value: { action: "ai_cmd_push", commandId: String(cmd.id) },
            },
          ],
        });
      }

      // Optional one-click reply back to linked external chat (e.g. 示例研发二群)
      if (
        (cmd.status === "committed" || cmd.status === "completed") &&
        cmd.linkedChatId &&
        !cmd.replySent
      ) {
        const defaultReply =
          cmd.suggestedChatReply ||
          (cmd.commitHash
            ? `${cmd.summary || "问题已修复"}（已提交 ${cmd.commitHash}）。`
            : cmd.summary || "");
        if (defaultReply) {
          elements.push({
            tag: "form",
            name: `aicmd_reply_form_${cmd.id}_${formRev}`,
            vertical_spacing: "8px",
            elements: [
              {
                tag: "input",
                name: "chat_reply_text",
                required: true,
                input_type: "multiline_text",
                rows: 2,
                width: "fill",
                label: {
                  tag: "plain_text",
                  content: `可选：以本人身份同步结果到「${cmd.linkedChatName || "原会话"}」`,
                },
                placeholder: { tag: "plain_text", content: "输入要回复原会话的内容..." },
                default_value: defaultReply,
              },
              {
                tag: "button",
                name: `btn_aicmd_reply_${cmd.id}`,
                form_action_type: "submit",
                type: "default",
                width: "fill",
                text: {
                  tag: "plain_text",
                  content: `💬 发送结果到「${(cmd.linkedChatName || "原会话").slice(0, 18)}」`,
                },
              },
            ],
          });
        }
      } else if (cmd.replySent && cmd.linkedChatName) {
        elements.push({
          tag: "markdown",
          content: `<font color='green'>✅ 已同步修复结果到「${cmd.linkedChatName}」</font>`,
        });
      }

      // Failure / cancelled recovery buttons
      if (cmd.status === "failed" || cmd.status === "cancelled") {
        const recoverCols: Array<Record<string, unknown>> = [
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "button",
                type: "primary",
                width: "fill",
                text: { tag: "plain_text", content: "🔄 重新执行" },
                behaviors: [
                  {
                    type: "callback",
                    value: { action: "ai_cmd_retry", commandId: String(cmd.id) },
                  },
                ],
              },
            ],
          },
        ];
        if (cmd.changedFiles.length > 0) {
          recoverCols.push({
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "button",
                type: "danger",
                width: "fill",
                text: { tag: "plain_text", content: "↩️ 清理残留改动" },
                behaviors: [
                  {
                    type: "callback",
                    value: { action: "ai_cmd_revert", commandId: String(cmd.id) },
                  },
                ],
              },
            ],
          });
        }
        elements.push({
          tag: "column_set",
          flex_mode: "bisect",
          horizontal_spacing: "8px",
          columns: recoverCols,
        });
      }

      if (cmd.linkedChatId.startsWith("oc_")) {
        elements.push({
          tag: "button",
          type: "default",
          size: "small",
          text: { tag: "plain_text", content: `打开原会话 · ${cmd.linkedChatName || "飞书"}` },
          behaviors: [
            {
              type: "open_url",
              default_url: `https://${applinkHost}/client/chat/open?openChatId=${encodeURIComponent(cmd.linkedChatId)}`,
              pc_url: "",
              ios_url: "",
              android_url: "",
            },
          ],
        });
      }
    }

    const durationStr = cmd.durationMs > 0 ? ` · 耗时 ${(cmd.durationMs / 1000).toFixed(1)}s` : "";
    elements.push({
      tag: "markdown",
      content: `<font color='grey'>CyberStar /ai 代码助手 · 任务 #${cmd.id}${durationStr} · ${formatLocalTime(cmd.updatedAt || cmd.createdAt)}</font>`,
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
        subtitle: { tag: "plain_text", content: subtitleParts.join(" · ") || "CyberStar /ai" },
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
        elements,
      },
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
