import type { ExtensionConfig } from "../../shared/schemas.js";

// Resolve on each turn: a running assistant may outlive a settings change.
export function localToolGuidance(extensions?: ExtensionConfig): string {
  const common = "先确认本机可用且已授权的 CLI、Skills 或 MCP 工具，仅在当前任务允许的范围内使用。工具不可用时选择其他合适的方式；无法完成时如实说明。";
  return extensions?.bytedance
    ? common + "\n仅对相应企业资源：Meego、ByteDoc、Codebase、BITS、TCE 可选用 `bytedcli`，游戏服运维可选用 `gamecli`。"
    : common + "可使用用户自行配置的工具，不要沿用旧会话中已关闭的扩展工具指引。";
}
