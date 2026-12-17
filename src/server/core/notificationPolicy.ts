import type { CopilotChatType, FeishuCopilotConfig, Urgency } from "../../shared/schemas.js";

/** Route a draft selected for notification to either the digest or an immediate card. */
export function shouldQueueNotification(input: {
  mode: FeishuCopilotConfig["notificationMode"];
  chatType: CopilotChatType;
  addressed: boolean;
  forceMention: boolean;
  urgency: Urgency;
  lowUrgencyDigestEnabled: boolean;
  focusActive: boolean;
  quietAllowUrgentMentions: boolean;
}): boolean {
  const urgent = input.forceMention || input.urgency === "high";
  if (input.focusActive) return !(urgent && input.quietAllowUrgentMentions);
  if (urgent) return false;
  if (input.mode === "priority") return true;
  if (input.mode === "focused" && input.chatType === "group" && !input.addressed) return true;
  return input.urgency === "low" && input.lowUrgencyDigestEnabled;
}
