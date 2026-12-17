import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { FeishuClient } from "../src/server/core/feishu.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import type { CopilotDraftRecord } from "../src/shared/schemas.js";

const draft: CopilotDraftRecord = {
  id: 12, chatId: "oc_room", chatType: "group", chatName: "研发",
  feishuMessageId: "om_12", senderId: "ou_1", senderName: "小白",
  messageCreatedAt: "2026-12-16T03:01:00.000Z",
  originalText: "今天可以发版吗？", aiSummary: "确认发版时间", aiReason: "",
  urgency: "normal", status: "pending", digestState: "none",
  suggestedReply: "我查一下。", editedReply: "我再确认一下。", suggestedReaction: "OK",
  cardMessageId: "om_card", replyMessageId: "", reactionSent: "", errorMessage: "",
  createdAt: "2026-12-16T03:01:03.000Z", updatedAt: "2026-12-16T03:01:03.000Z",
};

// Collect callbacks at every level, including those nested in a column set.
function callbacks(card: unknown) {
  const values: Record<string, string>[] = [];
  JSON.stringify(card, (_key, value) => {
    if (value?.type === "callback") values.push(value.value);
    return value;
  });
  return values;
}

function runtime() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-card-"));
  const rt = new CyberStarRuntime({ dataDir, loadEnv: false });
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await rt.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  rt.configManager.updateFromPatch({ feishu: { receiveIdType: "open_id", receiveId: "ou_owner" } });
  return rt;
}

describe("Feishu draft completion controls", () => {
  it.each(["pending", "failed"] as const)("keeps manual resolution distinct from dismissal on %s drafts", (status) => {
    const card = FeishuClient.buildCopilotDraftCard({ ...draft, status });
    expect(callbacks(card)).toEqual(expect.arrayContaining([
      { action: "resolve", draftId: "12" },
      { action: "dismiss", draftId: "12" },
    ]));
    expect(JSON.stringify(card)).toContain("我已处理");
  });

  it("offers completion without exposing another send after browser autofill", () => {
    const card = FeishuClient.buildCopilotDraftCard({ ...draft, replyMessageId: "web_fill_12" });
    expect(callbacks(card)).toEqual([{ action: "resolve", draftId: "12" }]);
    expect(JSON.stringify(card)).not.toContain("btn_send_");
  });

  it.each([
    ["manual", "副驾未代发消息"],
    ["reply", "检测到你已在飞书原会话回复"],
    ["task", "AI 任务结果已同步至原会话"],
  ] as const)("only allows reopening after %s resolution", (resolution, note) => {
    const card = FeishuClient.buildCopilotDraftCard({
      ...draft, status: "resolved", resolution, urgency: "high",
      replyMessageId: resolution === "manual" ? "web_fill_12" : "",
    }, "lark", { refineExpanded: true });
    const text = JSON.stringify(card);
    expect(text).toContain(note);
    expect(text).toContain("恢复待处理");
    expect(text).toContain("https://applink.larksuite.com/client/chat/open?openChatId=oc_room");
    expect(text).not.toContain("待手动发送");
    expect(text).not.toContain(draft.editedReply);
    expect(text).not.toContain('"tag":"form"');
    expect(callbacks(card)).toEqual([{ action: "reopen", draftId: "12" }]);
  });

  it.each(["sent", "sending", "dismissed"] as const)("does not offer completion controls on %s drafts", (status) => {
    expect(callbacks(FeishuClient.buildCopilotDraftCard({ ...draft, status }))).toEqual([]);
    expect(callbacks(FeishuClient.buildCopilotDraftCard({ ...draft, status, replyMessageId: "web_fill_legacy" }))).toEqual([]);
  });

  it.each(["", "web_fill_12"])("checks the owner and card, then resolves and reopens without sending (%s)", async (replyMessageId) => {
    const rt = runtime();
    const saved = rt.storage.insertCopilotDraft({ ...draft, replyMessageId });
    const resolve = callbacks(FeishuClient.buildCopilotDraftCard(saved)).find(v => v.action === "resolve")!;
    const click = (value: Record<string, string>, cardId = saved.cardMessageId, owner = "ou_owner") =>
      rt.copilot.handleCardAction({
        operator: { open_id: owner }, context: { open_message_id: cardId }, action: { value },
      });
    const send = vi.spyOn(rt.copilot, "approveAndSendDraft").mockResolvedValue(saved);
    const react = vi.spyOn(rt.copilot, "reactToDraft").mockResolvedValue(saved);
    for (const [cardId, owner] of [["", "ou_owner"], ["om_wrong", "ou_owner"], [saved.cardMessageId, "ou_other"]]) {
      expect((await click(resolve, cardId, owner)).toast).toMatchObject({ type: "warning" });
    }
    expect(rt.storage.getCopilotDraft(saved.id)?.status).toBe("pending");
    const resolved = await click(resolve);
    expect(resolved.toast).toMatchObject({ type: "success" });
    const [reopen] = callbacks(resolved.card);
    expect(reopen).toEqual({ action: "reopen", draftId: String(saved.id) });
    for (const action of ["send_reply", "react", "dismiss"]) {
      await click({ action, draftId: String(saved.id), emojiType: "OK" });
      expect(rt.storage.getCopilotDraft(saved.id)).toMatchObject({ status: "resolved", resolution: "manual" });
    }
    const restored = await click(reopen);
    expect(callbacks(restored.card)).toContainEqual(resolve);
    expect(rt.storage.getCopilotDraft(saved.id)).toMatchObject({
      status: "pending", resolution: "", editedReply: saved.editedReply, replyMessageId,
    });
    expect(send).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
  });
});

describe("Feishu message digest", () => {
  it("keeps shared digest cards intact and skips already resolved messages on bulk dismissal", async () => {
    const rt = runtime();
    const records = ["om_first", "om_second"].map(feishuMessageId =>
      rt.storage.insertCopilotDraft({ ...draft, feishuMessageId, digestState: "sent" }),
    );
    const [value] = callbacks(FeishuClient.buildCopilotDigestCard(records));
    vi.spyOn(rt.feishu, "isConfigured").mockReturnValue(true);
    const patch = vi.spyOn(rt.feishu, "patchCard").mockResolvedValue(undefined);
    await rt.copilot.setDraftResolution(records[0].id, "reply");
    expect(patch).not.toHaveBeenCalled();
    const result = await rt.copilot.handleCardAction({
      operator: { open_id: "ou_owner" }, context: { open_message_id: draft.cardMessageId },
      action: { value },
    });
    expect(result.toast).toMatchObject({ type: "info", content: expect.stringContaining("1 条") });
    expect(rt.storage.getCopilotDraft(records[0].id)?.status).toBe("resolved");
    expect(rt.storage.getCopilotDraft(records[1].id)?.status).toBe("dismissed");
  });

  it("puts high priority first and scopes bulk dismissal to visible rows", () => {
    const drafts = Array.from({ length: 16 }, (_, i) => ({ ...draft, id: i + 1 }));
    drafts[15].urgency = "high";
    drafts[15].aiSummary = "线上发布异常";
    drafts[14].aiSummary = "未展示的消息";
    const card = FeishuClient.buildCopilotDigestCard(drafts, { consoleUrl: "http://localhost:8790/" });
    const text = JSON.stringify(card);
    expect(text).toContain("含 1 条高优消息");
    expect(text).not.toContain("低优");
    expect(text).toContain("线上发布异常");
    expect(text).not.toContain("未展示的消息");
    expect(text).toContain("忽略上方 15 条");
    expect(text).toContain("http://localhost:8790/copilot#outstanding");
    expect(callbacks(card)).toEqual([{
      action: "dismiss_digest", draftIds: "16,1,2,3,4,5,6,7,8,9,10,11,12,13,14",
    }]);
    expect(drafts[0].id).toBe(1);
    expect(callbacks(FeishuClient.buildCopilotDigestCard(drafts, { dismissed: true }))).toEqual([]);
  });
});
