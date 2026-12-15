import { BasePlugin } from "../core/plugin.js";

/**
 * Phase 2 scaffold plugin:
 * Will use Feishu user OAuth + @larksuiteoapi/node-sdk WSClient card callbacks
 * to triage unread Feishu messages, draft replies with AI, and send as user upon one-click confirmation.
 */
export class FeishuCopilotPlugin extends BasePlugin {
  readonly id = "feishu_copilot";
  readonly name = "飞书消息 AI 副驾";
  readonly description =
    "（二期预留）结合飞书用户态 OAuth 与 SDK 长连接卡片回调：未读消息 AI 分级摘要 + 建议回复草稿，点击按钮一键以本人身份发送。";
  override readonly platforms = ["darwin", "windows", "linux"];
  override readonly maturity = "planned" as const;

  isEnabled(): boolean {
    return this.configManager.config.feishuCopilot.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.configManager.updateFromPatch({ feishuCopilot: { enabled } });
  }

  protected override async runLoop(signal: AbortSignal): Promise<void> {
    this.statusMessage = "二期骨架已就绪，待接入飞书用户态 OAuth 与 WSClient 卡片回调";
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
}
