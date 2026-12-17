import * as lark from "@larksuiteoapi/node-sdk";
import {
  getFeishuReactionPreset,
  resolveAiGeneratedTagText,
  type AiCommandRecord,
  type CopilotDraftRecord,
  type FeishuConfig,
  type FeishuDomain,
  type MeegoProposalRecord,
  type MemoryRecapPayload,
  type MorningBriefingPayload,
  type NotificationEvent,
  type Urgency,
} from "../../shared/schemas.js";
import { formatBriefingEventLines } from "./calendarHelper.js";
import { getCommitmentTiming } from "../../shared/commitments.js";
import { recapTrendRows, type ValueReport } from "../../shared/valueReport.js";
import { extractLinksFromText } from "./feishuUser.js";
import { selectManualResolvableLinks } from "./linkResolver.js";
import { detectNetworkProbeSuggestion } from "./netProbe.js";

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

type DailyCard = MemoryRecapPayload | MorningBriefingPayload;
type TrendDays = 1 | 7 | 30;
const commitmentLimits = {
  morning: { interactive: 4, visible: 8 },
  recap: { interactive: 6, visible: 10 },
};

/** Include named items in the morning focus list, never rows hidden behind a count. */
export function getCardCommitmentIds(payload: DailyCard): number[] {
  const morning = "weekdayLabel" in payload;
  const { visible } = commitmentLimits[morning ? "morning" : "recap"];
  const ids = new Set(payload.openCommitments.slice(0, visible).map(m => m.id));
  if (morning) {
    for (const item of payload.priorities?.focus ?? []) {
      if (item.kind === "task") ids.add(item.id);
    }
  }
  return [...ids];
}

type DailyButton = { label: string; primary?: boolean } & ({ value: Record<string, string> } | { url: string });

function dailyButtons(buttons: DailyButton[]) {
  return {
    tag: "column_set",
    flex_mode: buttons.length === 3 ? "trisect" : "bisect",
    horizontal_spacing: "8px",
    columns: buttons.map(button => ({
      tag: "column", width: "weighted", weight: 1,
      elements: [{
        tag: "button", type: button.primary ? "primary" : "default", size: "small", width: "fill",
        text: { tag: "plain_text", content: button.label },
        behaviors: ["value" in button
          ? { type: "callback", value: button.value }
          : { type: "open_url", default_url: button.url, pc_url: button.url, ios_url: "", android_url: "" }],
      }],
    })),
  };
}

function valueElements(report: ValueReport, days: TrendDays): Array<Record<string, unknown>> {
  const period = days === 1 ? null : days === 7 ? report.week : report.month;
  const metrics = period?.total ?? report.today;
  const tracked = (period?.days ?? [report.today]).filter(day => day.tracked);
  const title = period ? `近 ${days} 天趋势 · 已记录 ${tracked.length} 天` : "今日价值统计";
  const rate = (n: number | null) => n == null ? "—" : Number(n.toFixed(1)) + "%";
  const lines = [`**${title}**`];
  if (tracked.length) {
    lines.push(
      `估算省下 **${Number(metrics.saved.toFixed(1))}** 次操作 · 少打扰 **${metrics.avoided}** 次`,
      `提醒后 24 小时内完成 **${metrics.afterReminder}** 项 · 差点忘了 **${metrics.helped}** 项`,
      `<font color='grey'>草稿采纳率 ${rate(metrics.adoptionRate)} · 提醒压缩率 ${rate(metrics.compressionRate)} · 按时完成率 ${rate(metrics.onTimeRate)}</font>`,
    );
    if (tracked[0].date === report.startedOn) {
      lines.push(`<font color='grey'>${report.startedOn} 开始记录，首日数据可能不完整。</font>`);
    }
  } else {
    lines.push("这段时间尚未开始记录。");
  }
  if (period && tracked.length) {
    const step = days === 7 ? 1 : 5;
    lines.push(
      `**${step === 1 ? "按天" : "每 5 天汇总"}**　省下操作 / 少打扰 / 提醒后完成`,
      ...recapTrendRows(period.days, step).map(row =>
        `${row.range}　${row.saved} 次 / ${row.avoided} 次 / ${row.afterReminder} 项`),
    );
  }
  return [
    { tag: "markdown", content: lines.join("\n") },
    dailyButtons([1, 7, 30].filter(n => n !== days).map(n => ({
      label: n === 1 ? "回到今天" : `近 ${n} 天趋势`,
      value: { action: "value_trend", days: String(n) },
    }))),
  ];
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
    opts: {
      webFillOnly?: boolean;
      enableQuickNetworkProbe?: boolean;
      enableLinkResolution?: boolean;
      enableActionExecution?: boolean;
      appendAiGeneratedTag?: boolean;
      aiGeneratedTagText?: string;
      refineExpanded?: boolean;
      availableProjects?: Array<{ id: number; name: string }>;
    } = {},
  ): Record<string, unknown> {
    const applinkHost = domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
    const chatLabel = draft.chatType === "p2p" ? "单聊" : `群聊 · ${draft.chatName || "未命名群"}`;
    const isSimulated = draft.feishuMessageId.startsWith("sim_");
    const fillOnly = !isSimulated && opts.webFillOnly;
    const webFilled = draft.replyMessageId.startsWith("web_fill_");
    const prefix = isSimulated ? "[模拟] " : "";

    let headerTemplate = "blue";
    let headerTitle = `${prefix}🤖 飞书副驾 · ${draft.senderName || "新消息"}`;
    let statusTag = { text: "待确认", color: "blue" };

    if (draft.status === "resolved") {
      headerTemplate = "grey";
      headerTitle = `${prefix}已处理 · ${draft.senderName || "消息"}`;
      statusTag = { text: "已处理", color: "neutral" };
    } else if (webFilled && draft.status !== "dismissed") {
      headerTemplate = "orange";
      headerTitle = `已填入网页版，待手动发送 · ${draft.senderName || "消息"}`;
      statusTag = { text: "待手动发送", color: "orange" };
    } else if (draft.status === "sent") {
      const sentPreset = draft.reactionSent ? getFeishuReactionPreset(draft.reactionSent) : null;
      headerTemplate = "green";
      headerTitle = sentPreset
        ? `${prefix}✅ 已表情回复 ${sentPreset.emoji} · ${draft.senderName || "消息"}`
        : `${prefix}✅ 已以本人身份回复 · ${draft.senderName || "消息"}`;
      statusTag = { text: sentPreset ? "已表情回复" : "已发送", color: "green" };
    } else if (draft.status === "sending") {
      headerTemplate = "wathet";
      headerTitle = `${prefix}⏳ ${fillOnly ? "正在填入飞书网页版" : "正在通过飞书网页版发送"} · ${draft.senderName || "消息"}`;
      statusTag = { text: fillOnly ? "填入中" : "发送中", color: "blue" };
    } else if (draft.status === "dismissed") {
      headerTemplate = "grey";
      headerTitle = `${prefix}${webFilled ? "已处理" : "🙈 已忽略"} · ${draft.senderName || "消息"}`;
      statusTag = { text: webFilled ? "已处理" : "已忽略", color: "neutral" };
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
      `**原消息：** ${draft.originalText.slice(0, 600)}`,
      ...(draft.aiReason ? [`<font color='grey'>研判依据：${draft.aiReason}</font>`] : []),
    ];

    bodyElements.push({
      tag: "markdown",
      content: summaryLines.join("\n"),
    });

    // Keep these callbacks outside the reply form. None of them submits text.
    const appendDraftActions = (...actions: Array<"resolve" | "reopen" | "dismiss">) => {
      const labels = { resolve: "我已处理", reopen: "恢复待处理", dismiss: "忽略此条" };
      const buttons: Array<Record<string, unknown>> = actions.map((action) => ({
        tag: "button",
        type: "default",
        width: "fill",
        text: { tag: "plain_text", content: labels[action] },
        behaviors: [{ type: "callback", value: { action, draftId: String(draft.id) } }],
      }));
      if (draft.chatId.startsWith("oc_")) {
        buttons.push({
          tag: "button",
          type: "default",
          width: "fill",
          text: { tag: "plain_text", content: "打开原对话" },
          behaviors: [{
            type: "open_url",
            default_url: `https://${applinkHost}/client/chat/open?openChatId=${encodeURIComponent(draft.chatId)}`,
            pc_url: "",
            ios_url: "",
            android_url: "",
          }],
        });
      }
      if (buttons.length === 1) {
        bodyElements.push(buttons[0]);
      } else if (buttons.length > 1) {
        bodyElements.push({
          tag: "column_set",
          flex_mode: buttons.length === 3 ? "trisect" : "bisect",
          horizontal_spacing: "8px",
          columns: buttons.map((button) => ({
            tag: "column", width: "weighted", weight: 1, elements: [button],
          })),
        });
      }
    };

    if (draft.status === "resolved") {
      const note = draft.resolution === "reply"
        ? "检测到你已在飞书原会话回复，已移出待处理。"
        : draft.resolution === "task"
          ? "AI 任务结果已同步至原会话，已移出待处理。"
          : "你已将此条标记为已处理，副驾未代发消息。";
      bodyElements.push({
        tag: "markdown",
        content: `${note}\n<font color='grey'>恢复后可继续处理草稿，不会自动发送。</font>`,
      });
      appendDraftActions("reopen");
    } else if (webFilled && draft.status !== "dismissed") {
      // Legacy fill-only records may already have a terminal status.
      const canResolve = draft.status === "pending" || draft.status === "failed";
      const nextStep = canResolve
        ? "请在飞书网页版核对并手动发送，再点「我已处理」。副驾不会代为发送。"
        : "请在飞书原会话核对发送状态。";
      bodyElements.push({
        tag: "markdown",
        content: `**已填入网页版输入框**\n> ${draft.editedReply.replace(/\n/g, "\n> ")}\n${nextStep}`,
      });
      if (canResolve) appendDraftActions("resolve");
      else appendDraftActions();
    } else if (draft.status === "pending" || draft.status === "failed") {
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
            label: {
              tag: "plain_text",
              content: opts.appendAiGeneratedTag
                ? `建议回复（可编辑，发送时自动附带 ${resolveAiGeneratedTagText(opts.aiGeneratedTagText)}）`
                : "建议回复（可编辑后确认发送）",
            },
            placeholder: { tag: "plain_text", content: "输入要以本人身份回复的内容..." },
            default_value: draft.editedReply || draft.suggestedReply,
          },
          {
            tag: "button",
            // Form submissions can omit button values. Bind consent to the displayed action.
            name: `btn_send_${draft.id}_${fillOnly ? "fill_only" : "send"}`,
            form_action_type: "submit",
            type: "primary_filled",
            width: "fill",
            text: {
              tag: "plain_text",
              content: isSimulated ? "✅ 确认发送（演练回调）"
                : fillOnly ? "填入飞书网页版，手动发送" : "✅ 确认以本人身份发送",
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

      if (opts.enableLinkResolution !== false) {
        const resolvableLinks = selectManualResolvableLinks(
          extractLinksFromText(draft.originalText),
          [],
          3,
        );
        if (resolvableLinks.length > 0) {
          const alreadyResolved = draft.aiReason.includes("🔗 已解析");
          const firstLabel = resolvableLinks[0].categoryLabel || "链接";
          const btnText = alreadyResolved
            ? `🔗 重新解析链接（${resolvableLinks.length}个·刷新缓存）`
            : resolvableLinks.length > 1
              ? `🔗 用本地 Agent 解析 ${resolvableLinks.length} 个链接并更新草稿`
              : `🔗 用本地 Agent 解析${firstLabel}并更新草稿`;
          bodyElements.push({
            tag: "button",
            type: "default",
            width: "fill",
            text: {
              tag: "plain_text",
              content: btnText,
            },
            behaviors: [
              {
                type: "callback",
                value: {
                  action: "resolve_links",
                  draftId: String(draft.id),
                  forceRefresh: alreadyResolved ? "1" : "0",
                },
              },
            ],
          });
        }
      }

      if (opts.enableActionExecution !== false) {
        const actionLinks = selectManualResolvableLinks(
          extractLinksFromText(draft.originalText),
          [],
          3,
        ).filter(
          (l) =>
            (l.category === "feishu_base" ||
              l.category === "feishu_sheet" ||
              l.category === "feishu_doc" ||
              l.category === "feishu_wiki" ||
              l.category === "feishu_task" ||
              l.category === "feishu_approval" ||
              l.category === "meego" ||
              (l.category === "bytedance_internal" && l.categoryLabel !== "Codebase 代码/MR")),
        );
        const hasActionIntent =
          actionLinks.length > 0 ||
          /资产盘点|资产台账|更新状态|填表|填写|第\s*[一二三四五六七八九十\d]+\s*列|多维表格|电子表格|飞书表格|台账|发起审批|创建任务/i.test(
            draft.originalText,
          );
        if (hasActionIntent) {
          const targetLabel = actionLinks[0]?.categoryLabel || "表格/事务";
          bodyElements.push({
            tag: "button",
            type: "default",
            width: "fill",
            text: {
              tag: "plain_text",
              content: `🤖 用本地 Agent 拟定「${targetLabel}」执行方案（确认后再代写）`,
            },
            behaviors: [
              {
                type: "callback",
                value: {
                  action: "plan_action",
                  draftId: String(draft.id),
                },
              },
            ],
          });
        }
      }

      if (opts.enableQuickNetworkProbe !== false) {
        const probeSuggestion = detectNetworkProbeSuggestion(
          `${draft.originalText}\n${draft.aiSummary}`,
        );
        if (probeSuggestion) {
          bodyElements.push({
            tag: "button",
            type: "default",
            width: "fill",
            text: {
              tag: "plain_text",
              content: `${probeSuggestion.label}（本机只读实测回填草稿）`,
            },
            behaviors: [
              {
                type: "callback",
                value: {
                  action: "net_probe",
                  kind: probeSuggestion.kind,
                  target: probeSuggestion.target,
                  draftId: String(draft.id),
                },
              },
            ],
          });
        }
      }

      // Row 1: Follow-up / Switch project + Quick local project investigation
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
                type: opts.refineExpanded ? "primary" : "default",
                width: "fill",
                text: {
                  tag: "plain_text",
                  content: opts.refineExpanded ? "💬 收起追问面板" : "💬 追问 / 换工程",
                },
                behaviors: [
                  {
                    type: "callback",
                    value: {
                      action: opts.refineExpanded ? "close_refine" : "open_refine",
                      draftId: String(draft.id),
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
        ],
      });

      appendDraftActions("resolve", "dismiss");

      // Expandable top-level Card 2.0 form for multi-turn refinement & switching project
      // (Kept at top level instead of inside collapsible_panel per Feishu Card 2.0 spec)
      if (opts.refineExpanded) {
        const projectOptions: Array<Record<string, unknown>> = [
          {
            text: { tag: "plain_text", content: "自动判断（按补充指示）" },
            value: "auto",
          },
          {
            text: { tag: "plain_text", content: "不查工程（仅按指示改写草稿）" },
            value: "none",
          },
          ...(opts.availableProjects ?? []).slice(0, 18).map((p) => ({
            text: { tag: "plain_text", content: `📁 ${p.name}` },
            value: `project:${p.id}`,
          })),
        ];

        bodyElements.push({ tag: "hr" });
        bodyElements.push({
          tag: "markdown",
          content:
            "**💬 补充指示 / 指定工程继续推进**\n" +
            "<font color='grey'>可选指定本地工程并输入纠偏/追问说明，提交后将异步重新排查或改写并原位更新本卡片。</font>",
        });
        bodyElements.push({
          tag: "form",
          name: `copilot_refine_form_${draft.id}_${formRev}`,
          vertical_spacing: "8px",
          elements: [
            {
              tag: "select_static",
              name: "refine_project",
              width: "fill",
              placeholder: { tag: "plain_text", content: "指定本地工程（可选，默认自动判断）" },
              initial_option: "auto",
              options: projectOptions,
            },
            {
              tag: "input",
              name: "refine_instruction",
              required: false,
              input_type: "multiline_text",
              rows: 2,
              width: "fill",
              label: { tag: "plain_text", content: "追问 / 纠偏指示" },
              placeholder: {
                tag: "plain_text",
                content: "例如：找错工程了，请查客户端工程里的配置；或：别问对方要脚本，直接说已验证正常",
              },
            },
            {
              tag: "button",
              name: `btn_refine_${draft.id}`,
              form_action_type: "submit",
              type: "primary_filled",
              width: "fill",
              text: { tag: "plain_text", content: "🚀 按指示继续推进" },
            },
          ],
        });
      }

      bodyElements.push({
        tag: "markdown",
        content:
          "<font color='grey'>💡 不满意？点「💬 追问 / 换工程」或在飞书直接「引用回复」本卡片输入补充指令，即可多轮推进</font>",
      });
    } else if (draft.status === "sending") {
      const pendingText = draft.editedReply || draft.suggestedReply;
      bodyElements.push({
        tag: "markdown",
        content:
          `**待发送内容：**\n> ${pendingText.replace(/\n/g, "\n> ")}\n` +
          (fillOnly
            ? "<font color='grey'>正在填入本机飞书网页版，请核对后手动发送。</font>"
            : "<font color='grey'>正在通过本机飞书网页版以本人身份发送，完成后卡片会自动变为绿色……</font>"),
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
        bodyElements.push({
          tag: "markdown",
          content:
            `**已发送内容：**\n> ${sentText.replace(/\n/g, "\n> ")}\n` +
            (isSimulated
              ? "<font color='grey'>（模拟演练：已验证飞书卡片回调闭环，未向外部真实会话发送）</font>"
              : isWebReply
                ? "<font color='grey'>（已通过本机飞书网页版以本人身份发出）</font>"
                : `<font color='grey'>回复消息 ID：${draft.replyMessageId || "-"}</font>`),
        });
      }
      appendDraftActions();
    } else if (draft.status === "dismissed") {
      bodyElements.push({
        tag: "markdown",
        content: webFilled
          ? "<font color='grey'>已标记为处理完成，CyberStar 未代为发送。</font>"
          : "<font color='grey'>已标记为忽略，无需回复。</font>",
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
   * Build a digest of messages deferred by notification or quiet-hours preferences.
   */
  static buildCopilotDigestCard(
    drafts: CopilotDraftRecord[],
    opts: { consoleUrl?: string; dismissed?: boolean } = {},
  ): Record<string, unknown> {
    const dismissed = Boolean(opts.dismissed);
    const consoleUrl = (opts.consoleUrl || "http://127.0.0.1:8787").replace(/\/$/, "") + "/copilot#outstanding";
    // Quiet hours may defer even urgent messages. Never hide those behind ordinary updates.
    const rank = { high: 2, normal: 1, low: 0 };
    const shownDrafts = [...drafts].sort((a, b) => rank[b.urgency] - rank[a.urgency]).slice(0, 15);
    const urgentCount = drafts.filter((d) => d.urgency === "high").length;
    const lines = shownDrafts.map((d, idx) => {
      const scope = d.chatType === "p2p" ? "单聊" : d.chatName || "群聊";
      const summary = (d.aiSummary || d.originalText).replace(/\s+/g, " ").trim().slice(0, 68);
      const flag = d.urgency === "high" ? "高优 · " : "";
      return `**${idx + 1}. ${flag}[${scope}] ${d.senderName || "未知"}**\n${summary}`;
    });

    if (drafts.length > shownDrafts.length) {
      lines.push(`<font color='grey'>另有 ${drafts.length - shownDrafts.length} 条请在副驾查看，本卡片仅操作上方条目。</font>`);
    }

    const bodyElements: Array<Record<string, unknown>> = [
      {
        tag: "markdown",
        content: lines.join("\n\n") || "<font color='grey'>当前没有待汇总的消息。</font>",
      },
    ];

    if (dismissed) {
      bodyElements.push({
        tag: "markdown",
        content: "<font color='grey'>已处理本次汇总，最新状态请在副驾查看。</font>",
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
                type: "default",
                width: "fill",
                text: { tag: "plain_text", content: `忽略上方 ${shownDrafts.length} 条` },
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
                type: "primary_filled",
                width: "fill",
                text: { tag: "plain_text", content: "打开副驾逐条处理" },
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
      content: `<font color='grey'>CyberStar 飞书副驾 · ${formatLocalTime(new Date().toISOString())}</font>`,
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
            ? `✅ 飞书消息汇总已处理（${drafts.length} 条）`
            : `📬 飞书消息汇总（共 ${drafts.length} 条）`,
        },
        subtitle: {
          tag: "plain_text",
          content: dismissed ? "不会代发回复" : urgentCount
            ? `含 ${urgentCount} 条高优消息，请优先查看`
            : "根据你的提醒设置合并推送",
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
    payload: DailyCard,
    asOf: Date,
    trendDays: TrendDays = 1,
  ): Array<Record<string, unknown>> {
    const { openCommitments, helpedIds = [] } = payload;
    const cardKind = "weekdayLabel" in payload ? "morning" : "recap";
    const total = ("weekdayLabel" in payload ? payload.priorities?.open : payload.totalOpenCommitments) ?? openCommitments.length;
    const { interactive, visible } = commitmentLimits[cardKind];
    const els: Array<Record<string, unknown>> = [];
    if (!total) {
      return [{ tag: "markdown", content: "✅ 目前没有待跟进的承诺或待办。" }];
    }

    const actionable = openCommitments.slice(0, interactive);
    const canGiveFeedback = actionable.some(m => !helpedIds.includes(m.id));
    els.push({
      tag: "markdown",
      content: `**跟进承诺与待办（共 ${total} 项）**` +
        (canGiveFeedback ? "\n<font color='grey'>点「差点忘了」只记录这次提醒有用，待办仍会保留。</font>" : ""),
    });

    actionable.forEach((m, idx) => {
      const icon = m.importance === "high" ? "🔴" : "📌";
      const who = m.contactName ? `（${m.contactName}）` : "";
      const due = m.dueText ? ` · ⏰ ${getCommitmentTiming(m, asOf).label}` : "";
      const helped = helpedIds.includes(m.id);
      els.push({
        tag: "markdown",
        content: `${idx + 1}. ${icon} **${m.title}**${who}${due}` +
          (helped ? "\n<font color='green'>「差点忘了」已记录</font>" : ""),
      });
      const target: Record<string, string> = { memoryId: String(m.id), expectedUpdatedAt: m.updatedAt, cardKind };
      if (trendDays !== 1) target.days = String(trendDays);
      const buttons: DailyButton[] = [
        { label: "已完成", primary: true, value: { action: "memory_mark_done", ...target } },
        { label: "改到明天", value: { action: "memory_snooze_tomorrow", ...target } },
      ];
      if (!helped) buttons.push({ label: "差点忘了", value: { action: "memory_helped", ...target } });
      els.push(dailyButtons(buttons));
    });

    if (total > actionable.length) {
      const restLines = openCommitments.slice(interactive, visible).map((m, idx) => {
        const who = m.contactName ? `（${m.contactName}）` : "";
        return `${interactive + idx + 1}. ${m.title}${who}`;
      });
      const hidden = total - actionable.length - restLines.length;
      if (hidden > 0) {
        restLines.push(`另有 ${hidden} 项，请在工作台查看`);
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
    opts: { consoleUrl?: string; trendDays?: TrendDays } = {},
  ): Record<string, unknown> {
    const elements: Array<Record<string, unknown>> = [];
    const days = recap.valueReport ? opts.trendDays ?? 1 : 1;
    const open = recap.totalOpenCommitments ?? recap.openCommitments.length;
    if (recap.valueReport) {
      elements.push(...valueElements(recap.valueReport, days));
    }

    elements.push({
      tag: "markdown",
      content:
        `**今日数字足迹：** 发出回复 **${recap.todaySentReplies}** 条 · 新建草稿 **${recap.todayDraftsCreated}** 条 · 待确认 **${recap.pendingDrafts}** 条\n` +
        `**记忆沉淀：** 今日新增记忆 **${recap.todayMemoriesAdded}** 条 · 学习回复样本 **${recap.todaySamplesLearned}** 条`,
    });

    elements.push({ tag: "hr" });
    const asOf = new Date(recap.dateLabel + "T12:00:00");
    elements.push(...FeishuClient.buildInteractiveCommitmentElements(recap, Number.isNaN(asOf.getTime()) ? new Date() : asOf, days));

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

    if (opts.consoleUrl && recap.valueReport) {
      const base = opts.consoleUrl.replace(/\/+$/, "");
      elements.push(dailyButtons([7, 30].map(n => ({
        label: `工作台看 ${n} 天`,
        url: `${base}/#value-${n}`,
      }))));
    } else if (opts.consoleUrl) {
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
        template: open > 0 ? "indigo" : "green",
        title: {
          tag: "plain_text",
          content: `✨ CyberStar 今日星图复盘 · ${recap.dateLabel}`,
        },
        text_tag_list: [
          {
            tag: "text_tag",
            text: {
              tag: "plain_text",
              content: open > 0 ? `${open} 项待闭环` : "全部已清零",
            },
            color: open > 0 ? "orange" : "green",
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
    opts: { consoleUrl?: string; privateTarget?: boolean } = {},
  ): Record<string, unknown> {
    const elements: Array<Record<string, unknown>> = [];
    const dm = briefing.dateLabel.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const briefingDate = dm
      ? new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), 9, 0, 0, 0)
      : new Date();
    const eventLines = briefing.calendarConnected
      ? formatBriefingEventLines(briefing.todayEvents, briefingDate)
      : [];

    const plan = briefing.priorities;
    const open = plan?.open ?? briefing.openCommitments.length;
    const summaryParts = [
      `待处理草稿 **${briefing.pendingDrafts}** 条`,
      ...(plan ? [`逾期 **${plan.overdue}** 项`, `今天到期 **${plan.today}** 项`] : [`待办 **${open}** 项`]),
    ];
    if (briefing.calendarConnected) {
      summaryParts.push(`今日日程 **${eventLines.length}** 场`);
    }
    elements.push({
      tag: "markdown",
      content: summaryParts.join(" · "),
    });
    if (plan) {
      const lines = plan.focus.map((item, index) => {
        // Never put a local AI instruction or a private message summary into a group card.
        const title = item.kind === "command" ? `AI 任务 #${item.id}` :
          item.kind === "reply" && !opts.privateTarget ? `飞书回复 #${item.id}` : item.title;
        return `${index + 1}. ${title.replace(/[<>\[\]*_\r\n]/g, " ").slice(0, 64)} · ${item.reason}`;
      });
      elements.push({ tag: "markdown", content: lines.length
        ? "**今日优先**\n" + lines.join("\n") : "暂时没有需要优先处理的事项。" });
    }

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
    elements.push(...FeishuClient.buildInteractiveCommitmentElements(briefing, briefingDate));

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
              content: hasOpen ? `${open} 项待办` : "待办已清零",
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
   * Build Feishu Card JSON 2.0 interactive card for /ai coding & external action commands.
   * Supports both code-repo Diff/Commit confirmation AND two-phase external action Plan -> Confirm -> Execute.
   */
  static buildAiCommandCard(
    cmd: AiCommandRecord,
    domain: FeishuDomain = "feishu",
    replyFillOnly = false,
  ): Record<string, unknown> {
    const applinkHost = domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
    const isActionMode = cmd.taskMode === "action";
    const engineLabel: Record<string, string> = {
      codex_cli: "Codex CLI",
      agy_cli: "Antigravity CLI",
      openai_tools: "OpenAI Tools",
    };

    let headerTemplate = "blue";
    let headerTitle = isActionMode
      ? `🤖 CyberStar Agent · 任务 #${cmd.id}`
      : `🛠️ CyberStar /ai · 任务 #${cmd.id}`;
    let statusTag = { text: "执行中", color: "blue" };

    if (cmd.status === "queued") {
      headerTemplate = "wathet";
      headerTitle = isActionMode
        ? `⏳ CyberStar Agent 排队中 · #${cmd.id}`
        : `⏳ CyberStar /ai 排队中 · #${cmd.id}`;
      statusTag = { text: "排队中", color: "blue" };
    } else if (cmd.status === "running") {
      headerTemplate = "blue";
      const turnSuffix = cmd.turnCount > 1 ? ` · 第 ${cmd.turnCount} 轮` : "";
      headerTitle = isActionMode
        ? `🔍 Agent 调研/执行中${turnSuffix} · #${cmd.id}`
        : `🛠️ CyberStar /ai 处理中${turnSuffix} · #${cmd.id}`;
      statusTag = { text: isActionMode ? "执行调研中" : "执行中", color: "blue" };
    } else if (cmd.status === "awaiting_confirm") {
      headerTemplate = "orange";
      headerTitle = isActionMode
        ? `📝 执行方案已就绪 · 待确认执行 #${cmd.id}`
        : `📝 代码已修改 · 待确认提交 #${cmd.id}`;
      statusTag = { text: isActionMode ? "待确认执行" : "待确认提交", color: "orange" };
    } else if (cmd.status === "committing") {
      headerTemplate = "wathet";
      headerTitle = `⏳ 正在提交代码 · #${cmd.id}`;
      statusTag = { text: "提交中", color: "blue" };
    } else if (cmd.status === "executing") {
      headerTemplate = "wathet";
      headerTitle = `⚙️ 正在执行已确认动作 · #${cmd.id}`;
      statusTag = { text: "动作执行中", color: "blue" };
    } else if (cmd.status === "committed") {
      headerTemplate = "green";
      headerTitle = cmd.pushed
        ? `✅ 已提交并推送 · #${cmd.id}`
        : `✅ 已本地提交 · #${cmd.id}`;
      statusTag = { text: cmd.pushed ? "已推送" : "已本地提交", color: "green" };
    } else if (cmd.status === "completed") {
      headerTemplate = "green";
      headerTitle = isActionMode
        ? cmd.actionExecuted
          ? `✅ 动作已执行并验收 · #${cmd.id}`
          : `✨ Agent 调研完成 · #${cmd.id}`
        : `✨ CyberStar /ai 已完成 · #${cmd.id}`;
      statusTag = {
        text: isActionMode && cmd.actionExecuted ? "已执行验收" : "已完成",
        color: "green",
      };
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
      headerTitle = isActionMode
        ? `❌ Agent 执行失败 · #${cmd.id}`
        : `❌ /ai 执行失败 · #${cmd.id}`;
      statusTag = { text: "失败", color: "red" };
    }

    const subtitleParts = [
      isActionMode
        ? cmd.actionPlan?.toolHint
          ? `表格/动作执行 · ${cmd.actionPlan.toolHint}`
          : "表格/办公动作执行"
        : cmd.projectName
          ? `${cmd.projectName}${cmd.vcsBranch ? ` (${cmd.vcsBranch})` : ""}`
          : "自动匹配本地工程",
      engineLabel[cmd.engine] ?? cmd.engine,
      cmd.turnCount > 1
        ? `多轮会话 · 第 ${cmd.turnCount} 轮`
        : cmd.agentSessionId
          ? "可续聊会话"
          : "",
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
    if (!isActionMode && cmd.projectName) {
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
            ? "<font color='grey'>⏳ 正在等待前一个任务完成后自动执行……</font>"
            : isActionMode
              ? `<font color='grey'>🔍 正在调用 **${engineLabel[cmd.engine] ?? cmd.engine}** 调研目标工具/本机状态并处理任务，完成后自动更新此卡片……</font>`
              : `<font color='grey'>⚙️ 正在调用 **${engineLabel[cmd.engine] ?? cmd.engine}** 排查问题、修改代码并验证，完成后将自动更新此卡片……</font>`,
      });
      if (cmd.status === "running" && cmd.progressLog.trim()) {
        const safeLog = cmd.progressLog.replace(/```/g, "'''").slice(-900);
        elements.push({
          tag: "markdown",
          content: `**实时执行进度：**\n\`\`\`text\n${safeLog}\n\`\`\``,
        });
      }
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
    } else if (cmd.status === "executing") {
      const execLines = [
        ...(cmd.actionPlan?.title ? [`**执行方案：** ${cmd.actionPlan.title}`] : []),
        ...(cmd.actionUserNote ? [`**本人补充要求：** ${cmd.actionUserNote}`] : []),
        `<font color='grey'>⚙️ 已获本人确认，正在调用 **${engineLabel[cmd.engine] ?? cmd.engine}** 执行写入并回读核验，完成后自动更新此卡片……</font>`,
      ];
      elements.push({
        tag: "markdown",
        content: execLines.join("\n"),
      });
      if (cmd.progressLog.trim()) {
        const safeLog = cmd.progressLog.replace(/```/g, "'''").slice(-900);
        elements.push({
          tag: "markdown",
          content: `**实时执行进度：**\n\`\`\`text\n${safeLog}\n\`\`\``,
        });
      }
      elements.push({
        tag: "button",
        type: "default",
        size: "small",
        text: { tag: "plain_text", content: "🛑 取消执行" },
        behaviors: [
          {
            type: "callback",
            value: { action: "ai_cmd_cancel", commandId: String(cmd.id) },
          },
        ],
      });
    } else {
      const detailLines: string[] = [];
      if (cmd.summary) detailLines.push(`**结论：** ${cmd.summary}`);
      if (cmd.analysis) detailLines.push(`**核验说明：**\n${cmd.analysis.slice(0, 1200)}`);
      if (isActionMode && cmd.actionExecutionResult) {
        detailLines.push(`**执行与回读结果：**\n${cmd.actionExecutionResult.slice(0, 1200)}`);
      }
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

      // Structured Action Plan preview block for action mode
      if (isActionMode && cmd.actionPlan) {
        const plan = cmd.actionPlan;
        const riskBadge =
          plan.riskLevel === "high"
            ? "🔴 高风险"
            : plan.riskLevel === "low"
              ? "🟢 低风险"
              : "🟠 中风险";
        const planLines: string[] = [
          `**📋 拟执行方案：** ${plan.title}　（${riskBadge}${plan.toolHint ? ` · \`${plan.toolHint}\`` : ""}）`,
        ];
        if (plan.targetSummary) {
          planLines.push(`**目标对象：** ${plan.targetSummary}`);
        }
        if (plan.changes.length > 0) {
          const shown = plan.changes.slice(0, 12).map((ch, idx) => {
            const valPart = ch.before ? `\`${ch.before}\` → \`${ch.after}\`` : `→ \`${ch.after}\``;
            const reasonPart = ch.reason ? ` *(${ch.reason})*` : "";
            return `${idx + 1}. **${ch.item || `条目 ${idx + 1}`}**：${valPart}${reasonPart}`;
          });
          if (plan.changes.length > 12) {
            shown.push(`… 另有 ${plan.changes.length - 12} 项变更（可在 CyberStar 控制台查看全部）`);
          }
          planLines.push(`**拟变更明细（${plan.changes.length} 项）：**\n${shown.join("\n")}`);
        }
        if (plan.executionSteps.length > 0) {
          planLines.push(
            `**执行步骤：**\n${plan.executionSteps.slice(0, 6).map((s, i) => `${i + 1}. ${s}`).join("\n")}`,
          );
        }
        if (plan.warnings.length > 0) {
          planLines.push(
            `<font color='orange'>**⚠️ 注意事项：** ${plan.warnings.slice(0, 4).join("；")}</font>`,
          );
        }
        if (cmd.actionUserNote && cmd.actionExecuted) {
          planLines.push(`**执行时附带微调：** ${cmd.actionUserNote}`);
        }
        elements.push({ tag: "hr" });
        elements.push({
          tag: "markdown",
          content: planLines.join("\n"),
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

      // Interactive confirmation for action mode (awaiting_confirm)
      if (isActionMode && cmd.status === "awaiting_confirm" && cmd.actionPlan) {
        elements.push({
          tag: "form",
          name: `aicmd_action_form_${cmd.id}_${formRev}`,
          vertical_spacing: "8px",
          elements: [
            {
              tag: "input",
              name: "action_user_note",
              required: false,
              input_type: "multiline_text",
              rows: 2,
              width: "fill",
              label: {
                tag: "plain_text",
                content: "可选：补充修改意见或逐项微调（留空则严格按上述方案执行）",
              },
              placeholder: {
                tag: "plain_text",
                content: "例如：DEMO-002 改为「计划归还」，其余按方案更新为「继续使用」",
              },
              default_value: cmd.actionUserNote || "",
            },
            {
              tag: "button",
              name: `btn_aicmd_exec_${cmd.id}`,
              form_action_type: "submit",
              behaviors: [{
                type: "callback",
                value: { action: "ai_cmd_execute_action", commandId: String(cmd.id), expectedTurn: cmd.turnCount },
              }],
              type: "primary_filled",
              width: "fill",
              text: {
                tag: "plain_text",
                content: "✅ 确认并执行（将实际写入）",
              },
            },
          ],
        });

        elements.push({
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
                  type: "default",
                  width: "fill",
                  text: { tag: "plain_text", content: "🔄 重新核验拟定" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { action: "ai_cmd_retry", commandId: String(cmd.id), expectedTurn: cmd.turnCount },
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
                  type: "danger",
                  width: "fill",
                  text: { tag: "plain_text", content: "🛑 取消不执行" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { action: "ai_cmd_cancel", commandId: String(cmd.id) },
                    },
                  ],
                },
              ],
            },
          ],
        });
      }

      // Interactive actions for code mode (awaiting_confirm)
      if (!isActionMode && cmd.status === "awaiting_confirm" && cmd.changedFiles.length > 0) {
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
        !cmd.replySent && !cmd.replyFilled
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
                  content: replyFillOnly
                    ? "仅填入飞书网页版，需手动发送"
                    : `确认后会以本人身份直接发送到「${cmd.linkedChatName || "原会话"}」`,
                },
                placeholder: { tag: "plain_text", content: "输入要回复原会话的内容..." },
                default_value: defaultReply,
              },
              {
                tag: "button",
                name: `btn_aicmd_reply_${cmd.id}`,
                form_action_type: "submit",
                behaviors: [{
                  type: "callback",
                  value: {
                    action: "ai_cmd_notify_chat",
                    commandId: String(cmd.id),
                    expectedTurn: cmd.turnCount,
                    expectedDelivery: replyFillOnly ? "fill_only" : "send",
                  },
                }],
                type: "default",
                width: "fill",
                text: {
                  tag: "plain_text",
                  content: `${replyFillOnly ? "填入" : "发送结果到"}「${(cmd.linkedChatName || "原会话").slice(0, 18)}」`,
                },
              },
            ],
          });
        }
      } else if (cmd.replyFilled) {
        elements.push({
          tag: "markdown",
          content: `已填入「${cmd.linkedChatName || "原会话"}」。请在飞书网页版确认是否已手动发送。`,
        });
      } else if (cmd.replySent && cmd.linkedChatName) {
        elements.push({
          tag: "markdown",
          content: `<font color='green'>✅ 已同步修复结果到「${cmd.linkedChatName}」</font>`,
        });
      }

      // Failure / cancelled recovery buttons
      if (cmd.status === "failed" || cmd.status === "cancelled") {
        const recoverCols: Array<Record<string, unknown>> = [];
        if (isActionMode && cmd.actionPlan && !cmd.actionExecuted) {
          recoverCols.push({
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              {
                tag: "button",
                type: "primary",
                width: "fill",
                text: { tag: "plain_text", content: "🔄 重试执行方案" },
                behaviors: [
                  {
                    type: "callback",
                    value: { action: "ai_cmd_exec_retry", commandId: String(cmd.id), expectedTurn: cmd.turnCount },
                  },
                ],
              },
            ],
          });
        }
        recoverCols.push({
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            {
              tag: "button",
              type: isActionMode && cmd.actionPlan && !cmd.actionExecuted ? "default" : "primary",
              width: "fill",
              text: {
                tag: "plain_text",
                content: isActionMode ? "🔍 重新核验拟定" : "🔄 重新执行",
              },
              behaviors: [
                {
                  type: "callback",
                  value: { action: "ai_cmd_retry", commandId: String(cmd.id), expectedTurn: cmd.turnCount },
                },
              ],
            },
          ],
        });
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

      if (
        cmd.status === "awaiting_confirm" ||
        cmd.status === "completed" ||
        cmd.status === "committed" ||
        cmd.status === "failed" ||
        cmd.status === "cancelled"
      ) {
        const approvalHint =
          isActionMode && cmd.status === "awaiting_confirm"
            ? "（回复「确认/执行」可直接放行）"
            : "";
        elements.push({
          tag: "markdown",
          content: `<font color='grey'>💡 在机器人私聊中直接「引用回复」此卡片，可在同一会话继续追问、传截图或追加操作${approvalHint}</font>`,
        });
      }
    }

    const durationStr = cmd.durationMs > 0 ? ` · 耗时 ${(cmd.durationMs / 1000).toFixed(1)}s` : "";
    const turnStr = cmd.turnCount > 1 ? ` · 第 ${cmd.turnCount} 轮` : "";
    const footerLabel = isActionMode ? "CyberStar Agent 动作助手" : "CyberStar /ai 代码助手";
    elements.push({
      tag: "markdown",
      content: `<font color='grey'>${footerLabel} · 任务 #${cmd.id}${turnStr}${durationStr} · ${formatLocalTime(cmd.updatedAt || cmd.createdAt)}</font>`,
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

  /**
   * Build Feishu Card JSON 2.0 interactive confirmation card for a Meego comment proposal.
   * Supports editing the comment inline and publishing to Meego with one click or dismissing.
   */
  static buildMeegoProposalCard(
    proposal: MeegoProposalRecord,
    opts: {
      consoleUrl?: string;
      appendAiGeneratedTag?: boolean;
      aiGeneratedTagText?: string;
    } = {},
  ): Record<string, unknown> {
    const relationLabel =
      proposal.relation === "both"
        ? "指派给我 + 我关注"
        : proposal.relation === "watched"
          ? "我在关注人中"
          : "指派给我";
    const confMeta =
      proposal.confidence === "high"
        ? { label: "高置信度", color: "green" }
        : proposal.confidence === "medium"
          ? { label: "中置信度", color: "blue" }
          : { label: "低置信度", color: "grey" };

    const statusMeta =
      proposal.status === "published"
        ? { label: "已追加评论", color: "green", template: "green" }
        : proposal.status === "dismissed"
          ? { label: "已忽略", color: "grey", template: "grey" }
          : proposal.status === "failed"
            ? { label: "发布失败", color: "red", template: "red" }
            : { label: "待确认发布", color: "indigo", template: "indigo" };

    const elements: Array<Record<string, unknown>> = [];

    const metaParts = [
      `空间：**${proposal.projectName || proposal.projectKey}**`,
      `类型：**${proposal.workItemTypeName || proposal.workItemType || "工单"}**`,
      `状态：**${proposal.workItemStatus || "-"}**`,
      `关系：**${relationLabel}**`,
    ];
    if (proposal.priority) metaParts.push(`优先级：**${proposal.priority}**`);
    if (proposal.nodeNames.length > 0) {
      metaParts.push(`节点：**${proposal.nodeNames.join("、")}**`);
    }

    elements.push({
      tag: "markdown",
      content: `${metaParts.join(" · ")}\n\n**核心结论：** ${proposal.summary || "已完成只读排查"}`,
    });

    if (proposal.analysis && proposal.analysis !== proposal.summary) {
      elements.push({
        tag: "markdown",
        content: `**排查依据：**\n${proposal.analysis.slice(0, 900)}`,
      });
    }

    if (proposal.evidences.length > 0) {
      const evLines = proposal.evidences.slice(0, 5).map((e) => {
        const refPart = e.ref ? `（\`${e.ref}\`）` : "";
        return `- [${e.kind}] ${e.summary}${refPart}`;
      });
      elements.push({
        tag: "markdown",
        content: `**核验证据：**\n${evLines.join("\n")}`,
      });
    }

    if (proposal.riskFlags.length > 0) {
      elements.push({
        tag: "markdown",
        content: `<font color='orange'>⚠️ 留意提示：${proposal.riskFlags.join("、")}</font>`,
      });
    }

    elements.push({ tag: "hr" });

    if (proposal.status === "pending" || proposal.status === "failed") {
      if (proposal.errorMessage) {
        elements.push({
          tag: "markdown",
          content: `<font color='red'>上次发布报错：${proposal.errorMessage.slice(0, 200)}</font>`,
        });
      }
      elements.push({
        tag: "form",
        name: `meego_form_${proposal.id}`,
        elements: [
          {
            tag: "input",
            name: "meego_comment",
            required: true,
            input_type: "multiline_text",
            rows: 4,
            width: "fill",
            label: {
              tag: "plain_text",
              content: opts.appendAiGeneratedTag
                ? `拟追加的 Meego 评论（可编辑，发布时自动附带 ${resolveAiGeneratedTagText(opts.aiGeneratedTagText)}）`
                : "拟追加的 Meego 评论（可编辑后确认发布）",
            },
            placeholder: { tag: "plain_text", content: "输入要追加到 Meego 的评论内容..." },
            default_value: proposal.editedComment || proposal.suggestedComment,
          },
          {
            tag: "button",
            name: `btn_meego_publish_${proposal.id}`,
            form_action_type: "submit",
            type: "primary_filled",
            width: "fill",
            text: {
              tag: "plain_text",
              content: "✅ 确认追加到 Meego 评论",
            },
            behaviors: [
              {
                type: "callback",
                value: {
                  action: "meego_publish",
                  proposalId: String(proposal.id),
                },
              },
            ],
          },
        ],
      });

      const actionCols: Array<Record<string, unknown>> = [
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
              text: { tag: "plain_text", content: "跳过 / 忽略" },
              behaviors: [
                {
                  type: "callback",
                  value: {
                    action: "meego_dismiss",
                    proposalId: String(proposal.id),
                  },
                },
              ],
            },
          ],
        },
      ];

      if (proposal.workItemUrl) {
        actionCols.push({
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            {
              tag: "button",
              type: "default",
              size: "small",
              width: "fill",
              text: { tag: "plain_text", content: "🔗 打开 Meego 单" },
              behaviors: [
                {
                  type: "open_url",
                  default_url: proposal.workItemUrl,
                  pc_url: proposal.workItemUrl,
                  ios_url: "",
                  android_url: "",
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
        columns: actionCols,
      });
    } else if (proposal.status === "published") {
      elements.push({
        tag: "markdown",
        content:
          `**✅ 已追加到 Meego 评论**${proposal.publishedCommentId ? `（comment_id: \`${proposal.publishedCommentId}\`）` : ""}\n` +
          `${(proposal.editedComment || proposal.suggestedComment).slice(0, 600)}`,
      });
      if (proposal.workItemUrl) {
        elements.push({
          tag: "button",
          type: "default",
          size: "small",
          text: { tag: "plain_text", content: "🔗 打开 Meego 查看评论" },
          behaviors: [
            {
              type: "open_url",
              default_url: proposal.workItemUrl,
              pc_url: proposal.workItemUrl,
              ios_url: "",
              android_url: "",
            },
          ],
        });
      }
    } else {
      elements.push({
        tag: "markdown",
        content: `<font color='grey'>已忽略该评论草稿，未向 Meego 写入任何内容。</font>`,
      });
    }

    const footerParts = [
      `CyberStar Meego 主动式 Agent · 提案 #${proposal.id}`,
      `工单 #${proposal.workItemId}`,
    ];
    if (opts.consoleUrl) {
      footerParts.push(`[控制台](${opts.consoleUrl})`);
    }
    elements.push({
      tag: "markdown",
      content: `<font color='grey'>${footerParts.join(" · ")}</font>`,
    });

    return {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: "default",
      },
      header: {
        template: statusMeta.template,
        title: {
          tag: "plain_text",
          content: `🧩 Meego #${proposal.workItemId} ${proposal.workItemName}`.slice(0, 80),
        },
        text_tag_list: [
          {
            tag: "text_tag",
            text: { tag: "plain_text", content: statusMeta.label },
            color: statusMeta.color,
          },
          {
            tag: "text_tag",
            text: { tag: "plain_text", content: confMeta.label },
            color: confMeta.color,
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
   * Build Feishu Card JSON 2.0 morning digest summary for overnight Meego proposals.
   */
  static buildMeegoDigestCard(
    proposals: MeegoProposalRecord[],
    opts: { consoleUrl?: string } = {},
  ): Record<string, unknown> {
    const lines = proposals.slice(0, 8).map((p, idx) => {
      const rel = p.relation === "both" ? "指派+关注" : p.relation === "watched" ? "关注" : "指派";
      const conf = p.confidence === "high" ? "高" : p.confidence === "medium" ? "中" : "低";
      const titleLink = p.workItemUrl
        ? `[#${p.workItemId} ${p.workItemName.slice(0, 36)}](${p.workItemUrl})`
        : `#${p.workItemId} ${p.workItemName.slice(0, 36)}`;
      return `${idx + 1}. **${titleLink}**（${rel} · ${conf}置信）\n   ${p.summary.slice(0, 72)}`;
    });

    const elements: Array<Record<string, unknown>> = [
      {
        tag: "markdown",
        content:
          `夜间/空闲巡检共整理出 **${proposals.length}** 条有明确依据的 Meego 评论草稿（均尚未自动发布，下方已附逐条确认卡片）：\n\n` +
          lines.join("\n\n"),
      },
    ];

    if (opts.consoleUrl) {
      elements.push({
        tag: "button",
        type: "default",
        size: "small",
        text: { tag: "plain_text", content: "在 CyberStar 插件中心集中处理" },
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

    return {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: "default",
      },
      header: {
        template: "indigo",
        title: {
          tag: "plain_text",
          content: `🌙 Meego 夜间巡检晨报 · ${proposals.length} 条待确认结论`,
        },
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
