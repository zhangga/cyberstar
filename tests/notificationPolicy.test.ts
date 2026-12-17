import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { shouldQueueNotification } from "../src/server/core/notificationPolicy.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { FeishuCopilotConfigSchema } from "../src/shared/schemas.js";
import {
  preparePreferences,
  type Patch,
  type PreferenceSection,
} from "../src/web/components/copilotPreferenceValidation.js";
import { searchSettings } from "../src/web/lib/settingsSearch.js";

type Notification = Parameters<typeof shouldQueueNotification>[0];

const base: Notification = {
  mode: "standard",
  chatType: "group",
  addressed: false,
  forceMention: false,
  urgency: "normal",
  lowUrgencyDigestEnabled: true,
  focusActive: false,
  quietAllowUrgentMentions: true,
};

function queued(patch: Partial<Notification>) {
  return shouldQueueNotification({ ...base, ...patch });
}

describe("copilot notification routing", () => {
  it("preserves standard routing, including the independent low priority preference", () => {
    expect(queued({})).toBe(false);
    expect(queued({ urgency: "low" })).toBe(true);
    expect(queued({ urgency: "low", lowUrgencyDigestEnabled: false })).toBe(false);
  });

  it("batches background group traffic while keeping direct questions and chats in focused mode", () => {
    const focused = { mode: "focused" } as const;
    expect(queued(focused)).toBe(true);
    expect(queued({ ...focused, lowUrgencyDigestEnabled: false })).toBe(true);
    expect(queued({ ...focused, addressed: true })).toBe(false);
    expect(queued({ ...focused, chatType: "p2p" })).toBe(false);
    expect(queued({ ...focused, chatType: "p2p", urgency: "low" })).toBe(true);
    expect(queued({ ...focused, addressed: true, urgency: "low", lowUrgencyDigestEnabled: false })).toBe(false);
  });

  it("batches non-urgent messages in priority mode even if low priority batching is off", () => {
    const priority = { mode: "priority", lowUrgencyDigestEnabled: false } as const;
    expect(queued({ ...priority, addressed: true })).toBe(true);
    expect(queued({ ...priority, chatType: "p2p" })).toBe(true);
    expect(queued({ ...priority, chatType: "p2p", urgency: "low" })).toBe(true);
  });

  it("delivers queued normal drafts at the scheduled time and skips already resolved ones", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cyberstar-notifications-"));
    const rt = new CyberStarRuntime({ dataDir, loadEnv: false });
    try {
      rt.configManager.updateFromPatch({
        feishuCopilot: {
          notificationMode: "priority", lowUrgencyDigestEnabled: false, wsCallbacksEnabled: false,
          digestSchedule: "fixed", digestTimes: ["12:00"],
        },
      });
      vi.spyOn(rt.ai, "draftFeishuReply").mockResolvedValue({
        urgency: "normal", shouldNotify: true, summary: "待确认", suggestedReply: "可以", reason: "普通消息",
      });
      vi.spyOn(rt.feishu, "canSend").mockReturnValue(true);
      const send = vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_digest");
      const simulate = (messageText: string) => rt.copilot.simulateIncomingMessage({
        chatType: "p2p", messageText, sendCard: true, respectDigest: true,
      });
      const first = await simulate("可以发版吗？");
      const second = await simulate("可以归档吗？");
      expect(rt.storage.getCopilotDraftCounts().digestQueued).toBe(2);
      await rt.copilot.setDraftResolution(first.id, "manual");
      const tick = (h: number, m: number) => rt.copilot.maybeRunScheduledDigest(new Date(2026, 11, 17, h, m));
      await tick(11, 59);
      expect(send).not.toHaveBeenCalled();
      await tick(12, 2);
      await tick(12, 3);
      expect(send).toHaveBeenCalledTimes(1);
      expect(rt.storage.getCopilotDraft(first.id)).toMatchObject({ status: "resolved", digestState: "none" });
      expect(rt.storage.getCopilotDraft(second.id)).toMatchObject({ status: "pending", digestState: "sent" });
    } finally {
      await rt.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each(["standard", "focused", "priority"] as const)("respects mentions and focus overrides in %s", (mode) => {
    expect(queued({ mode, urgency: "high" })).toBe(false);
    expect(queued({ mode, forceMention: true, urgency: "low" })).toBe(false);
    expect(queued({ mode, focusActive: true, chatType: "p2p" })).toBe(true);
    expect(queued({ mode, focusActive: true, forceMention: true })).toBe(false);
    expect(queued({ mode, focusActive: true, urgency: "high" })).toBe(false);
    const quiet = { mode, focusActive: true, quietAllowUrgentMentions: false };
    expect(queued({ ...quiet, forceMention: true })).toBe(true);
    expect(queued({ ...quiet, urgency: "high" })).toBe(true);
  });
});

describe("copilot notification preferences", () => {
  it("keeps existing notification behavior for older configs and patches only edited fields", () => {
    expect(FeishuCopilotConfigSchema.parse({ lowUrgencyDigestEnabled: false })).toMatchObject({
      notificationMode: "standard",
      autoResolveReplies: true,
      lowUrgencyDigestEnabled: false,
    });
    const patch: Patch = { notificationMode: "focused", autoResolveReplies: false };
    const edits = new Map<PreferenceSection, Patch>([["strategy", patch]]);
    expect(preparePreferences(edits)).toEqual({ payload: patch, issues: [] });
  });

  it("links invalid values and search results to the correct strategy controls", () => {
    const invalid = { notificationMode: "silent", autoResolveReplies: "false" } as unknown as Patch;
    const edits = new Map<PreferenceSection, Patch>([["strategy", invalid]]);
    const { issues } = preparePreferences(edits);
    expect(issues.map(issue => issue.key).sort()).toEqual(["autoResolveReplies", "notificationMode"]);
    expect(searchSettings("减少群聊提醒", "standard")[0].target).toBe("/copilot#strategy/notificationMode");
    expect(searchSettings("原会话 已回复", "developer")[0].target).toBe("/copilot#strategy/autoResolveReplies");
  });
});
