import * as lark from "@larksuiteoapi/node-sdk";
import type { FeishuConfig, NotificationEvent, Urgency } from "../../shared/schemas.js";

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
