import { BasePlugin } from "../core/plugin.js";

/**
 * Phase 3 scaffold plugin:
 * Queries official Feishu attendance records at clock-in/clock-out checkpoints and sends
 * a strong reminder card ONLY when a punch is missing (100% compliant, no fake auto-punching).
 */
export class AttendanceGuardPlugin extends BasePlugin {
  readonly id = "attendance_guard";
  readonly name = "飞书漏打卡守卫";
  readonly description =
    "（三期预留）上下班节点调用飞书官方考勤接口检查当日打卡状态，仅在漏打时触发强提醒卡片（合规零风控，不做外挂代打）。";
  override readonly platforms = ["darwin", "windows", "linux"];
  override readonly maturity = "planned" as const;

  isEnabled(): boolean {
    return this.configManager.config.attendanceGuard.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.configManager.updateFromPatch({ attendanceGuard: { enabled } });
  }

  protected override async runLoop(signal: AbortSignal): Promise<void> {
    this.statusMessage = "三期骨架已就绪，待接入飞书考勤 API 定时检查";
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
}
