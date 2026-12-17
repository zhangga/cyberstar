import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeishuClient } from "../src/server/core/feishu.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const plan = {
  sessionId: "session_1",
  text: JSON.stringify({
    summary: "需要写入",
    needs_write_confirmation: true,
    action_plan: { title: "更新表格", changes: [{ item: "状态", after: "完成" }] },
    suggested_chat_reply: "旧的拟定文案",
  }),
};
const done = { sessionId: "session_1", text: JSON.stringify({ ok: true, summary: "本轮结果" }) };

describe("AI task confirmation and delivery", () => {
  let rt: CyberStarRuntime;
  let app: ReturnType<typeof createApp>;
  beforeEach(() => {
    rt = new CyberStarRuntime({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-task-safety-")),
      loadEnv: false,
    });
    rt.configManager.updateFromPatch({
      feishu: { receiveId: "ou_owner", receiveIdType: "open_id" },
      feishuCopilot: { replyDeliveryMode: "auto", webAutoFillOnly: true, appendAiGeneratedTag: false },
    });
    vi.spyOn(rt.feishu, "canSend").mockReturnValue(false);
    vi.spyOn(rt.feishu, "patchCard").mockResolvedValue(undefined);
    vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_fake");
    vi.spyOn(rt.feishuUser, "sendChatMessageAsUser").mockRejectedValue(new Error("unexpected API delivery"));
    vi.spyOn(rt.feishuWebSender, "sendMessageToChat").mockResolvedValue({
      delivered: false, filledOnly: true, strategy: "fake", resolvedChatTitle: "群聊", currentUrl: "",
    });
    app = createApp(rt);
  });
  afterEach(async () => {
    await rt.aiCommands.waitForIdle();
    await rt.stop();
    vi.restoreAllMocks();
    fs.rmSync(rt.dataDir, { recursive: true, force: true });
  });

  async function startTask() {
    const task = await rt.aiCommands.enqueueCommand({
      feishuMessageId: "om_task", sourceChannel: "console", chatId: "oc_group", chatName: "群聊",
      chatType: "group", isBotDm: false, explicitTaskMode: "action", rawText: "/ai 更新表格", sendCard: false,
    });
    await rt.aiCommands.waitForIdle();
    return rt.storage.getAiCommand(task!.id)!;
  }
  function submit(id: number, action: string, body: Record<string, unknown>) {
    return app.request(`/api/ai-commands/${id}/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
  }

  it("keeps manual console planning independent of chat listening and enterprise tool hints", async () => {
    rt.configManager.updateFromPatch({ aiCommand: { enabled: false, engine: "codex_cli" } });
    const agent = vi.spyOn(rt.aiCommands, "runLocalCliAgent").mockResolvedValue(plan);
    expect((await startTask()).status).toBe("awaiting_confirm");
    expect(agent.mock.calls[0][0]).toMatchObject({ engine: "codex_cli", mode: "plan" });
    expect(agent.mock.calls[0][0].prompt).not.toMatch(/bytedcli|gamecli/i);
  });

  it("keeps pending clarifications, replans and retries in plan mode after switching to autonomous", async () => {
    const agent = vi.spyOn(rt.aiCommands, "runLocalCliAgent").mockResolvedValue(plan);
    const task = await startTask();
    expect(task.status).toBe("awaiting_confirm");
    rt.configManager.updateFromPatch({ aiCommand: { executionPolicy: "autonomous" } });
    await rt.aiCommands.continueCommand(task.id, "先核对第一项");
    await rt.aiCommands.waitForIdle();
    await rt.aiCommands.replanActionCommand(task.id, "换个方案");
    await rt.aiCommands.waitForIdle();
    await rt.aiCommands.cancelCommand(task.id);
    await rt.aiCommands.retryCommand(task.id);
    await rt.aiCommands.waitForIdle();
    expect(agent.mock.calls.map(([input]) => input.mode)).toEqual(["plan", "plan", "plan", "plan"]);
    const latest = rt.storage.getAiCommand(task.id)!;
    expect(latest).toMatchObject({ turnCount: 4, status: "awaiting_confirm", actionExecuted: false });
    const stale = await submit(task.id, "execute-action", { expectedTurn: task.turnCount });
    expect(stale.status).toBe(400);
    const card = await rt.copilot.handleCardAction({
      operator: { open_id: "ou_owner" },
      action: { value: { action: "ai_cmd_execute_action", commandId: task.id, expectedTurn: task.turnCount } },
    });
    expect(card.toast).toMatchObject({ type: "warning" });
    expect(agent).toHaveBeenCalledTimes(4);
    agent.mockResolvedValueOnce(done);
    const confirmed = await submit(task.id, "execute-action", { expectedTurn: latest.turnCount });
    expect(confirmed.status).toBe(200);
    expect(agent.mock.calls[4][0].mode).toBe("execute");
    expect(rt.storage.getAiCommand(task.id)).toMatchObject({ status: "completed", suggestedChatReply: "" });
  });

  it("does not promote a queued follow-up when the policy changes before the worker runs", async () => {
    const agent = vi.spyOn(rt.aiCommands, "runLocalCliAgent").mockResolvedValue(done);
    const task = await startTask();
    const followup = rt.aiCommands.continueCommand(task.id, "再核对一下");
    rt.configManager.updateFromPatch({ aiCommand: { executionPolicy: "autonomous" } });
    await followup;
    await rt.aiCommands.waitForIdle();
    expect(agent.mock.calls[1][0].mode).toBe("plan");
    await rt.aiCommands.continueCommand(task.id, "新增一条记录");
    await rt.aiCommands.waitForIdle();
    expect(agent.mock.calls[2][0].mode).toBe("autonomous");
  });

  it("rejects a cancelled plan's old confirmation even if its turn number still matches", async () => {
    const agent = vi.spyOn(rt.aiCommands, "runLocalCliAgent").mockResolvedValue(plan);
    const task = await startTask();
    await rt.aiCommands.cancelCommand(task.id);
    const response = await rt.copilot.handleCardAction({
      operator: { open_id: "ou_owner" },
      action: { value: { action: "ai_cmd_execute_action", commandId: task.id, expectedTurn: task.turnCount } },
    });
    expect(response.toast).toMatchObject({ type: "warning" });
    expect(rt.storage.getAiCommand(task.id)?.status).toBe("cancelled");
    expect(agent).toHaveBeenCalledTimes(1);
  });

  it("removes the previous reply and rejects earlier turns on both the console and Feishu", async () => {
    vi.spyOn(rt.aiCommands, "runLocalCliAgent").mockResolvedValue(done);
    const task = await startTask();
    const filled = await rt.aiCommands.notifyLinkedChat(task.id, "上轮内容", { expectedDelivery: "fill_only" });
    expect(filled.replyFilled).toBe(true);
    const next = await rt.aiCommands.continueCommand(task.id, "更新结果");
    expect(next).toMatchObject({ suggestedChatReply: "", replyFilled: false, replySent: false });
    await rt.aiCommands.waitForIdle();
    const latest = rt.storage.getAiCommand(task.id)!;
    expect(latest.suggestedChatReply).toBe("");
    const card = JSON.stringify(FeishuClient.buildAiCommandCard(latest, "feishu", true));
    expect(card).not.toContain("上轮内容");
    expect(card).toContain("仅填入飞书网页版");
    expect(card).toContain('"expectedTurn":2');
    const stale = await submit(task.id, "notify-chat", { text: "旧回复", expectedDelivery: "fill_only", expectedTurn: 1 });
    expect(stale.status).toBe(400);
    const oldCard = await rt.copilot.handleCardAction({
      operator: { open_id: "ou_owner" },
      action: { name: "btn_aicmd_reply_" + task.id, form_value: { chat_reply_text: "旧回复" },
        value: { expectedTurn: 1, expectedDelivery: "fill_only" } },
    });
    expect(oldCard.toast).toMatchObject({ type: "warning" });
    expect(rt.feishuWebSender.sendMessageToChat).toHaveBeenCalledTimes(1);
    await rt.aiCommands.notifyLinkedChat(task.id);
    expect(rt.feishuWebSender.sendMessageToChat).toHaveBeenLastCalledWith(expect.objectContaining({ text: "本轮结果" }));
  });

  it("blocks an old fill-only button after the settings change to actual delivery", async () => {
    vi.spyOn(rt.aiCommands, "runLocalCliAgent").mockResolvedValue(done);
    const task = await startTask();
    expect(await (await app.request("/api/ai-commands")).json()).toMatchObject({ replyFillOnly: true });
    rt.configManager.updateFromPatch({ feishuCopilot: { webAutoFillOnly: false } });
    const response = await submit(task.id, "notify-chat", { text: "结果", expectedTurn: 1, expectedDelivery: "fill_only" });
    expect(response.status).toBe(400);
    const clicked = await rt.copilot.handleCardAction({
      operator: { open_id: "ou_owner" },
      action: { name: "btn_aicmd_reply_" + task.id, form_value: { chat_reply_text: "结果" },
        value: { expectedTurn: 1, expectedDelivery: "fill_only" } },
    });
    expect(clicked.toast).toMatchObject({ type: "warning" });
    expect(rt.feishuWebSender.sendMessageToChat).not.toHaveBeenCalled();
    expect(rt.feishuUser.sendChatMessageAsUser).not.toHaveBeenCalled();
  });
});
