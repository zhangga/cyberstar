import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeFeishuEmojiType,
  type CopilotDraftRecord,
} from "../src/shared/schemas.js";
import { inferHeuristicReaction } from "../src/server/core/ai.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import { parseFeishuMessageContent } from "../src/server/core/feishuUser.js";
import {
  isFeishuLoginUrl,
  isFeishuMessengerUrl,
  selectBestChatMatch,
} from "../src/server/core/feishuWebSender.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-copilot-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function storeDraft(rt: CyberStarRuntime, key: string, status: CopilotDraftRecord["status"] = "pending", ageHours = 0) {
  const iso = new Date(Date.now() - ageHours * 3600_000).toISOString();
  return rt.storage.insertCopilotDraft({
    feishuMessageId: key, chatId: "oc_test", chatName: "测试", chatType: "p2p",
    senderId: "ou_test", senderName: "同事", originalText: "今天开会吗？", messageCreatedAt: iso,
    urgency: "low", aiSummary: "", aiReason: "", suggestedReply: "原建议", editedReply: "上次编辑",
    cardMessageId: "", replyMessageId: "", status, digestState: "queued",
    errorMessage: "", createdAt: iso, updatedAt: iso,
  });
}

describe("Legacy draft retention", () => {
  it("keeps pending and failed drafts for the full legacy period on first maintenance", async () => {
    const dataDir = makeTmpDir();
    const seed = new CyberStarRuntime({ dataDir, loadEnv: false });
    try {
      seed.storage.setKv("app_config", { feishuCopilot: { draftRetentionHours: 168 } });
      storeDraft(seed, "legacy_pending", "pending", 96);
      storeDraft(seed, "legacy_failed", "failed", 96);
      storeDraft(seed, "expired", "pending", 192);
    } finally {
      await seed.stop();
    }

    const rt = new CyberStarRuntime({ dataDir, loadEnv: false });
    try {
      expect(rt.configManager.config.feishuCopilot.pendingDraftRetentionHours).toBe(168);
      expect(rt.runMaintenance().deletedDrafts).toBe(1);
      expect(rt.storage.getCopilotDraftCounts()).toMatchObject({ total: 2, pending: 1, failed: 1 });
      rt.configManager.updateFromPatch({ feishuCopilot: { pendingDraftRetentionHours: 12 } });
      rt.configManager.updateFromPatch({ feishuCopilot: { draftRetentionHours: 240 } });
      expect(rt.configManager.config.feishuCopilot.pendingDraftRetentionHours).toBe(12);
    } finally {
      await rt.stop();
    }

    const reopened = new CyberStarRuntime({ dataDir, loadEnv: false });
    try {
      expect(reopened.configManager.config.feishuCopilot.pendingDraftRetentionHours).toBe(12);
      expect(reopened.runMaintenance().deletedDrafts).toBe(2);
    } finally {
      await reopened.stop();
    }
  });

  it("restores legacy backups with the longer TTL, preserving explicit settings and global disable", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    try {
      const app = createApp(rt);
      const restore = async (feishuCopilot: Record<string, number>) => {
        const res = await app.request("/api/system/restore", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ backup: { schemaVersion: 1, config: { feishuCopilot } } }),
        });
        expect(res.status).toBe(200);
        return rt.configManager.config.feishuCopilot;
      };
      expect((await restore({ draftRetentionHours: 240 })).pendingDraftRetentionHours).toBe(240);
      expect((await restore({ draftRetentionHours: 168, pendingDraftRetentionHours: 6 })).pendingDraftRetentionHours).toBe(6);
      expect((await restore({ draftRetentionHours: 24 })).pendingDraftRetentionHours).toBe(72);
      expect((await restore({ draftRetentionHours: 0 })).draftRetentionHours).toBe(0);
      storeDraft(rt, "disabled", "pending", 96);
      expect(rt.runMaintenance().deletedDrafts).toBe(0);
    } finally {
      await rt.stop();
    }
  });
});

describe("Explicit draft rewrites", () => {
  function setup() {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    rt.configManager.updateFromPatch({
      feishu: { receiveId: "ou_owner" },
      ai: { enabled: true, provider: "openai", baseUrl: "https://example.com/v1", apiKey: "test", model: "test" },
    });
    const draft = storeDraft(rt, "om_rewrite");
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const respond = (reply: unknown, notify = false) => fetch.mockResolvedValueOnce(Response.json({
      choices: [{ message: { content: JSON.stringify({ should_notify: notify, suggested_reply: reply }) } }],
    }));
    return { rt, draft, fetch, respond };
  }

  it("rewrites the current form input without sending, even when the model says not to notify", async () => {
    const { rt, draft, fetch, respond } = setup();
    try {
      const card = FeishuClient.buildCopilotDraftCard(draft);
      const form = (card.body as { elements: { tag: string }[] }).elements.find(e => e.tag === "form");
      const send = vi.spyOn(rt.copilot, "approveAndSendDraft");
      const regenerate = vi.spyOn(rt.copilot, "regenerateDraft");
      for (const style of ["concise", "polite", "defer"]) {
        const name = `btn_rewrite_${draft.id}_${style}`;
        expect(JSON.stringify(form)).toContain(name);
        respond(`新回复-${style}`);
        await rt.copilot.handleCardAction({
          operator: { open_id: "ou_owner" },
          action: { name, form_value: { reply_text: `刚输入-${style}` } },
        });
        await regenerate.mock.results.at(-1)?.value;
        expect(fetch.mock.calls.at(-1)?.[1]?.body).toContain(`刚输入-${style}`);
        expect(rt.storage.getCopilotDraft(draft.id)).toMatchObject({
          suggestedReply: `新回复-${style}`, editedReply: "", status: "pending", aiReason: draft.aiReason,
        });
      }
      expect(send).not.toHaveBeenCalled();
    } finally {
      await rt.stop();
    }
  });

  it("uses stored edits for legacy cards and leaves automatic suppression intact", async () => {
    const { rt, draft, fetch, respond } = setup();
    try {
      respond("简短回复");
      const updated = await rt.copilot.regenerateDraft(draft.id, undefined, "concise");
      expect(fetch.mock.calls[0][1]?.body).toContain(draft.editedReply);
      expect(fetch.mock.calls[0][1]?.body).not.toContain("静默不回复原则");
      expect(updated.suggestedReply).toBe("简短回复");
      respond("再次缩短");
      const regenerate = vi.spyOn(rt.copilot, "regenerateDraft");
      await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner" },
        action: { value: { action: "rewrite", style: "concise", draftId: String(draft.id) } },
      });
      await regenerate.mock.results[0].value;
      expect(fetch.mock.calls[1][1]?.body).toContain(updated.suggestedReply);
      expect(rt.storage.getCopilotDraft(draft.id)?.suggestedReply).toBe("再次缩短");
      respond("不应展示");
      expect(await rt.ai.draftFeishuReply({ chatType: "group", chatName: "测试", senderName: "同事", messageText: "同步结果" }))
        .toMatchObject({ shouldNotify: false, suggestedReply: "" });
    } finally {
      await rt.stop();
    }
  });

  it.each([
    ["disabled", { enabled: false }],
    ["incomplete", { model: "" }],
  ] as const)("protects manual edits on the web and cards when AI is %s", async (_, ai) => {
    const { rt, draft, fetch } = setup();
    try {
      rt.configManager.updateFromPatch({ ai });
      expect(rt.ai.isReady()).toBe(false);
      const app = createApp(rt);
      const operator = { open_id: "ou_owner" };
      const legacy = await rt.copilot.handleCardAction({
        operator,
        action: { value: { action: "rewrite", style: "polite", draftId: String(draft.id) } },
      });
      expect(legacy.toast).toMatchObject({ type: "warning", content: expect.stringContaining("已保留") });
      expect(legacy.card).toBeUndefined();
      expect(rt.storage.getCopilotDraft(draft.id)).toEqual(draft);

      const original = rt.storage.updateCopilotDraft(draft.id, { editedReply: "" })!;
      const res = await app.request(`/api/copilot/drafts/${draft.id}/regenerate`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ style: "concise", replyText: "周四下午三点，不是上午" }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining("已保留") });
      expect(rt.storage.getCopilotDraft(draft.id)).toEqual(original);

      const rewrite = (text: string) => rt.copilot.handleCardAction({
        operator,
        action: { name: `btn_rewrite_${draft.id}_concise`, form_value: { reply_text: text } },
      });
      const edited = await rewrite("刚在卡片输入的回复");
      expect(edited.toast).toMatchObject({ type: "warning", content: expect.stringContaining("已保留") });
      expect(edited.card).toBeUndefined();
      expect(rt.storage.getCopilotDraft(draft.id)).toEqual(original);

      const unchanged = await rewrite(original.suggestedReply);
      expect(unchanged.toast).toMatchObject({ type: "success" });
      expect(rt.storage.getCopilotDraft(draft.id)?.suggestedReply).toBe("收到，我稍后确认回复。");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await rt.stop();
    }
  });

  it("leaves the draft untouched on blank, malformed or failed rewrites", async () => {
    const { rt, draft, respond, fetch } = setup();
    try {
      const app = createApp(rt);
      respond("  ");
      respond("", true);
      respond({ invalid: true });
      fetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "not JSON" } }] }));
      for (let i = 0; i < 5; i++) {
        const res = await app.request(`/api/copilot/drafts/${draft.id}/regenerate`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ style: "concise", replyText: "工作台手动编辑" }),
        });
        expect(res.status).toBe(400);
        expect(fetch.mock.calls.at(-1)?.[1]?.body).toContain("工作台手动编辑");
        expect(rt.storage.getCopilotDraft(draft.id)).toEqual(draft);
      }
    } finally {
      await rt.stop();
    }
  });
});

describe("Copilot delivery safeguards", () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  }

  it("rejects stale fill-only and send buttons on the web and refreshes legacy cards", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    try {
      const draft = storeDraft(rt, "om_intent");
      rt.configManager.updateFromPatch({ feishu: { receiveId: "ou_owner" } });
      const web = vi.spyOn(rt.feishuWebSender, "sendMessageToChat").mockRejectedValue(new Error("unexpected"));
      const openApi = vi.spyOn(rt.feishuUser, "replyMessageAsUser").mockRejectedValue(new Error("unexpected"));
      const app = createApp(rt);
      const submitCard = (name: string) => rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner" },
        action: { name, form_value: { reply_text: "用户编辑" } },
      });
      for (const webAutoFillOnly of [true, false]) {
        rt.configManager.updateFromPatch({ feishuCopilot: { webAutoFillOnly } });
        const expectedDelivery = webAutoFillOnly ? "send" : "fill_only";
        const res = await app.request(`/api/copilot/drafts/${draft.id}/send`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ replyText: "用户编辑", expectedDelivery }),
        });
        expect(res.status).toBe(400);
        await expect(rt.copilot.approveAndSendDraft(draft.id, "用户编辑", { expectedDelivery }))
          .rejects.toThrow("发送方式已变化");
        const current = webAutoFillOnly ? "fill_only" : "send";
        for (const name of [`btn_send_${draft.id}_${expectedDelivery}`, `btn_send_${draft.id}`]) {
          const result = await submitCard(name);
          expect(result.toast).toMatchObject({ type: "warning" });
          expect(JSON.stringify(result.card)).toContain(`btn_send_${draft.id}_${current}`);
          expect(JSON.stringify(result.card)).toContain("用户编辑");
        }
      }
      rt.configManager.updateFromPatch({ feishuCopilot: { replyDeliveryMode: "openapi" } });
      await expect(rt.copilot.approveAndSendDraft(draft.id, "用户编辑", { expectedDelivery: "fill_only" }))
        .rejects.toThrow("发送方式已变化");
      expect(web).not.toHaveBeenCalled();
      expect(openApi).not.toHaveBeenCalled();
      expect(rt.storage.getCopilotDraft(draft.id)).toEqual(draft);
    } finally {
      await rt.stop();
    }
  });

  it("locks delivery while the browser is busy, preserving fill-only even if settings change", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    try {
      rt.configManager.updateFromPatch({ feishuCopilot: { webAutoFillOnly: true } });
      const draft = storeDraft(rt, "om_locked");
      const done = deferred();
      const sender = vi.spyOn(rt.feishuWebSender, "sendMessageToChat").mockImplementation(async req => {
        await done.promise;
        return { delivered: false, filledOnly: req.fillOnly === true, strategy: "test", resolvedChatTitle: "测试", currentUrl: "" };
      });
      const reaction = vi.spyOn(rt.feishuUser, "addMessageReactionAsUser").mockRejectedValue(new Error("unexpected"));
      const delivery = rt.copilot.approveAndSendDraft(draft.id, "手动发送", { expectedDelivery: "fill_only" });
      expect(rt.storage.getCopilotDraft(draft.id)?.status).toBe("sending");
      rt.configManager.updateFromPatch({ feishuCopilot: { webAutoFillOnly: false } });
      await expect(rt.copilot.approveAndSendDraft(draft.id, "重复")).rejects.toThrow();
      await expect(rt.copilot.dismissDraft(draft.id)).rejects.toThrow();
      await expect(rt.copilot.reactToDraft(draft.id, "Get")).rejects.toThrow();
      done.resolve();
      expect(await delivery).toMatchObject({ status: "pending", replyMessageId: expect.stringMatching(/^web_fill_/) });
      await expect(rt.copilot.reactToDraft(draft.id, "Get")).rejects.toThrow();
      expect(sender).toHaveBeenCalledTimes(1);
      expect(sender).toHaveBeenCalledWith(expect.objectContaining({ fillOnly: true }));
      expect(reaction).not.toHaveBeenCalled();
    } finally {
      await rt.stop();
    }
  });

  it("blocks a queued reaction when a draft was handled elsewhere", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    try {
      const reaction = vi.spyOn(rt.feishuUser, "addMessageReactionAsUser")
        .mockResolvedValue({ reactionId: "r1", emojiType: "Get" });
      for (const state of ["sent", "dismissed", "sending"] as const) {
        const draft = storeDraft(rt, "om_other_" + state, state);
        await expect(rt.copilot.reactToDraft(draft.id, "Get")).rejects.toThrow("未发送表情");
        expect(rt.storage.getCopilotDraft(draft.id)).toEqual(draft);
      }
      expect(reaction).not.toHaveBeenCalled();
      const draft = storeDraft(rt, "om_react_once");
      await rt.copilot.reactToDraft(draft.id, "Get");
      await expect(rt.copilot.reactToDraft(draft.id, "Get")).rejects.toThrow();
      await expect(rt.copilot.approveAndSendDraft(draft.id, "过时的草稿", { expectedDelivery: "send" }))
        .rejects.toThrow("未重复发送");
      expect(reaction).toHaveBeenCalledTimes(1);
      expect(rt.storage.getCopilotDraft(draft.id)).toMatchObject({ status: "sent", digestState: "none" });
    } finally {
      await rt.stop();
    }
  });

  it("never resurrects a draft sent or dismissed while an AI rewrite or follow-up was running", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    try {
      vi.spyOn(rt.ai, "isReady").mockReturnValue(true);
      const ai = vi.spyOn(rt.ai, "draftFeishuReply");
      for (const method of ["rewrite", "followup"] as const) {
        const draft = storeDraft(rt, "sim_race_" + method);
        const started = deferred();
        const done = deferred();
        ai.mockImplementationOnce(async () => {
          started.resolve();
          await done.promise;
          return { shouldNotify: true, urgency: "low" as const, summary: "新版", suggestedReply: "迟到的结果", reason: "" };
        });
        const pending = method === "rewrite"
          ? rt.copilot.regenerateDraft(draft.id, undefined, "concise")
          : rt.copilot.refineDraft(draft.id, { instruction: "请改写", mode: "rewrite", source: "web" });
        await started.promise;
        const handled = method === "rewrite"
          ? await rt.copilot.approveAndSendDraft(draft.id, "已回复")
          : await rt.copilot.dismissDraft(draft.id);
        done.resolve();
        await expect(pending).rejects.toThrow("未覆盖原稿");
        expect(rt.storage.getCopilotDraft(draft.id)).toEqual(handled);
      }
    } finally {
      await rt.stop();
    }
  });
});

describe("Draft delivery and retention", () => {
  it("blocks explicit blanks on both the console and the card", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    try {
      rt.configManager.updateFromPatch({ feishu: { receiveId: "ou_owner" } });
      const draft = storeDraft(rt, "om_blank");
      const sender = vi.spyOn(rt.feishuWebSender, "sendMessageToChat").mockRejectedValue(new Error("unexpected"));
      const app = createApp(rt);
      for (const replyText of ["", "   ", null]) {
        const res = await app.request(`/api/copilot/drafts/${draft.id}/send`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ replyText }),
        });
        expect(res.status).toBe(400);
        expect((await res.json() as { error: string }).error).toContain("不能为空");
        const card = await rt.copilot.handleCardAction({
          operator: { open_id: "ou_owner" },
          action: { name: `btn_send_${draft.id}`, form_value: { reply_text: replyText } },
        });
        expect(card.toast).toMatchObject({ type: "warning", content: "回复内容不能为空" });
      }
      expect(sender).not.toHaveBeenCalled();
      expect(rt.storage.getCopilotDraft(draft.id)).toMatchObject({ status: "pending", editedReply: "上次编辑" });
    } finally {
      await rt.stop();
    }
  });

  it("keeps fill-only drafts awaiting manual action without learning, re-queueing or resending", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    try {
      rt.configManager.updateFromPatch({ feishuCopilot: { webAutoFillOnly: true } });
      const draft = storeDraft(rt, "om_fill");
      const sender = vi.spyOn(rt.feishuWebSender, "sendMessageToChat").mockResolvedValue({
        filledOnly: true, delivered: false, strategy: "test", resolvedChatTitle: "测试", currentUrl: "",
      });
      const learn = vi.spyOn(rt.memory, "onReplySent");
      const filled = await rt.copilot.approveAndSendDraft(draft.id, "今天下午三点");
      expect(sender).toHaveBeenCalledWith(expect.objectContaining({ fillOnly: true }));
      expect(filled).toMatchObject({ status: "pending", digestState: "none", replyMessageId: expect.stringMatching(/^web_fill_/) });
      expect(learn).not.toHaveBeenCalled();
      expect(rt.storage.getCopilotDraftCounts()).toMatchObject({ sent: 0, pending: 1, digestQueued: 0 });
      const card = JSON.stringify(FeishuClient.buildCopilotDraftCard(filled));
      expect(card).toContain("待手动发送");
      expect(card).not.toContain("btn_send_");
      expect(card).not.toContain("已发送");
      rt.configManager.updateFromPatch({ feishuCopilot: { webAutoFillOnly: false } });
      await expect(rt.copilot.approveAndSendDraft(draft.id)).rejects.toThrow("手动发送");
      expect(sender).toHaveBeenCalledTimes(1);
      await rt.copilot.dismissDraft(draft.id);
      expect(rt.storage.getCopilotDraftCounts()).toMatchObject({ pending: 0, dismissed: 1 });
      rt.storage.updateCopilotDraft(draft.id, { status: "sent" }); // Legacy fill-only record.
      expect(rt.memory.bootstrapFromSentDrafts().importedSamples).toBe(0);
    } finally {
      await rt.stop();
    }
  });

  it("uses separate TTLs in maintenance and manual pruning while honoring global disable", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    try {
      for (const state of ["pending", "sent", "failed", "dismissed"] as const) {
        storeDraft(rt, state, state, 36);
      }
      storeDraft(rt, "old", "pending", 80);
      expect(rt.runMaintenance().deletedDrafts).toBe(3);
      expect(rt.storage.getCopilotDraftCounts()).toMatchObject({ pending: 1, failed: 1, total: 2 });
      rt.configManager.updateFromPatch({ feishuCopilot: { draftRetentionHours: 0, pendingDraftRetentionHours: 8 } });
      expect(rt.copilot.pruneExpiredDrafts().deletedDrafts).toBe(0);
      rt.configManager.updateFromPatch({ feishuCopilot: { draftRetentionHours: 24 } });
      expect(rt.copilot.pruneExpiredDrafts().deletedDrafts).toBe(2);
      expect(rt.storage.hasCopilotDraftByMessageId("pending")).toBe(true);
    } finally {
      await rt.stop();
    }
  });

  it("batches fixed-time digests across delayed polls, skips quiet periods and respects simulation", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir(), loadEnv: false });
    try {
      rt.configManager.updateFromPatch({
        feishuCopilot: { digestSchedule: "fixed", digestTimes: ["12:00", "18:00"], wsCallbacksEnabled: false },
      });
      const send = vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_digest");
      vi.spyOn(rt.feishu, "canSend").mockReturnValue(true);
      const mock = await rt.copilot.simulateIncomingMessage({
        chatType: "group", chatName: "闲聊", senderName: "同事", messageText: "今天下午茶到了，大家自取哈",
        respectDigest: true,
      });
      expect(mock.digestState).toBe("none");
      storeDraft(rt, "first");
      const tick = (h: number, m: number) => rt.copilot.maybeRunScheduledDigest(new Date(2026, 11, 17, h, m));
      await tick(11, 59);
      expect(send).not.toHaveBeenCalled();
      await tick(12, 3);
      expect(send).toHaveBeenCalledTimes(1);
      storeDraft(rt, "second");
      await tick(14, 0);
      expect(send).toHaveBeenCalledTimes(1);
      rt.configManager.updateFromPatch({ feishuCopilot: { quietHoursEnabled: true, quietWorkEnd: "17:00" } });
      await tick(18, 1);
      expect(send).toHaveBeenCalledTimes(1);
      rt.configManager.updateFromPatch({ feishuCopilot: { quietHoursEnabled: false } });
      await tick(18, 3);
      expect(send).toHaveBeenCalledTimes(2);
      expect(rt.storage.getCopilotDraftCounts().digestQueued).toBe(0);
    } finally {
      await rt.stop();
    }
  });
});

describe("Feishu Copilot (Phase 2)", () => {
  it("parses Feishu text, post, interactive, and file message contents cleanly", () => {
    expect(parseFeishuMessageContent("text", JSON.stringify({ text: "下午三点开会" }))).toBe(
      "下午三点开会",
    );
    expect(
      parseFeishuMessageContent("text", JSON.stringify({ text: "<p>编辑后的消息内容</p>" })),
    ).toBe("编辑后的消息内容");
    expect(
      parseFeishuMessageContent(
        "post",
        JSON.stringify({
          title: "周报提醒",
          content: [[{ tag: "text", text: "请提交" }, { tag: "at", user_name: "张三" }]],
        }),
      ),
    ).toBe("周报提醒\n请提交@张三");
    expect(
      parseFeishuMessageContent("file", JSON.stringify({ file_name: "release-notes.pdf" })),
    ).toBe("[文件] release-notes.pdf");
    expect(
      parseFeishuMessageContent("text", JSON.stringify({ text: "@_user_1 请看下 @_all" }), [
        { key: "@_user_1", id: "ou_me", idType: "open_id", name: "张三" },
        { key: "@_all", id: "all", idType: "", name: "所有人" },
      ]),
    ).toBe("@张三 请看下 @所有人");
    expect(parseFeishuMessageContent("image", "{}")).toBe("[图片]");
  });

  it("builds valid Card 2.0 interactive form card for pending drafts and locked card when sent", () => {
    const baseDraft: CopilotDraftRecord = {
      id: 7,
      feishuMessageId: "om_real_123",
      chatId: "oc_group_456",
      chatName: "研发发布群",
      chatType: "group",
      senderId: "ou_sender_1",
      senderName: "李四",
      originalText: "紧急：请确认今晚的发布单",
      messageCreatedAt: "2026-12-15T14:00:00.000Z",
      urgency: "high",
      aiSummary: "需确认今晚发布单",
      aiReason: "命中紧急关键词",
      suggestedReply: "收到，我马上核对发布单。",
      suggestedReaction: "",
      editedReply: "",
      cardMessageId: "om_card_1",
      replyMessageId: "",
      reactionSent: "",
      status: "pending",
      digestState: "none",
      errorMessage: "",
      createdAt: "2026-12-15T14:00:01.000Z",
      updatedAt: "2026-12-15T14:00:01.000Z",
    };

    const pendingCard = FeishuClient.buildCopilotDraftCard(baseDraft, "feishu") as {
      schema: string;
      header: { template: string; title: { content: string } };
      body: { elements: Array<{ tag: string; name?: string }> };
    };
    expect(pendingCard.schema).toBe("2.0");
    expect(pendingCard.header.template).toBe("red");
    expect(
      pendingCard.body.elements.some(
        (el) => el.tag === "form" && Boolean(el.name?.startsWith("copilot_form_7_")),
      ),
    ).toBe(true);

    const sentCard = FeishuClient.buildCopilotDraftCard(
      { ...baseDraft, status: "sent", replyMessageId: "om_reply_999" },
      "feishu",
    ) as {
      header: { template: string };
      body: { elements: Array<{ tag: string }> };
    };
    expect(sentCard.header.template).toBe("green");
    expect(sentCard.body.elements.some((el) => el.tag === "form")).toBe(false);
  });

  it("handles simulate, Web API send/dismiss/regenerate, and WSClient card.action.trigger callbacks", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      // Configure app credentials + owner open_id
      await app.request("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          feishu: {
            appId: "cli_test_app",
            appSecret: "sec_test_123456",
            receiveId: "ou_owner_1",
            receiveIdType: "open_id",
          },
        }),
      });

      // Status endpoint
      const stRes = await app.request("/api/copilot/status");
      expect(stRes.status).toBe(200);
      const st = (await stRes.json()) as {
        auth: { authorized: boolean; requiredScopes: string[] };
        counts: { pending: number };
        redirectCallbackUrl: string;
      };
      expect(st.auth.authorized).toBe(false);
      expect(st.auth.requiredScopes).toContain("im:message.p2p_msg:get_as_user");
      expect(st.auth.requiredScopes).not.toContain("im:message.send_as_user");
      expect(st.redirectCallbackUrl).toContain("/api/copilot/oauth/callback");

      // Web sender initial status endpoint
      const webStRes = await app.request("/api/copilot/web-sender/status");
      expect(webStRes.status).toBe(200);
      const webSt = (await webStRes.json()) as { ok: boolean; status: { state: string } };
      expect(webSt.ok).toBe(true);
      expect(webSt.status.state).toBe("closed");

      // Authorize URL generation
      const authUrlRes = await app.request("/api/copilot/oauth/authorize-url");
      expect(authUrlRes.status).toBe(200);
      const authUrlJson = (await authUrlRes.json()) as { ok: boolean; url: string };
      expect(authUrlJson.ok).toBe(true);
      expect(authUrlJson.url).toContain("accounts.feishu.cn/open-apis/authen/v1/authorize");
      expect(authUrlJson.url).toContain("cli_test_app");

      // Simulate draft #1 (without hitting live Feishu API)
      const simRes = await app.request("/api/copilot/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatType: "p2p",
          senderName: "王五",
          messageText: "紧急，帮忙看下接口文档",
          sendCard: false,
        }),
      });
      expect(simRes.status).toBe(200);
      const simJson = (await simRes.json()) as { ok: boolean; draft: CopilotDraftRecord };
      expect(simJson.ok).toBe(true);
      expect(simJson.draft.urgency).toBe("high");
      expect(simJson.draft.status).toBe("pending");

      // Non-owner callback attempt must be rejected
      const nonOwnerResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_stranger_999" },
        action: {
          name: `btn_send_${simJson.draft.id}`,
          form_value: { reply_text: "越权回复" },
        },
      })) as { toast?: { type: string } };
      expect(nonOwnerResp.toast?.type).toBe("warning");
      expect(rt.storage.getCopilotDraft(simJson.draft.id)?.status).toBe("pending");

      // Owner submits edited text via Card 2.0 form callback
      const ownerResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        action: {
          name: `btn_send_${simJson.draft.id}`,
          form_value: { reply_text: "收到，10 分钟后给你确认结果！" },
        },
      })) as { toast?: { type: string }; card?: { type: string; data: { header: { template: string } } } };
      expect(ownerResp.toast?.type).toBe("success");
      expect(ownerResp.card?.data.header.template).toBe("green");

      const updated = rt.storage.getCopilotDraft(simJson.draft.id)!;
      expect(updated.status).toBe("sent");
      expect(updated.editedReply).toBe("收到，10 分钟后给你确认结果！\n[AI 生成]");

      // Simulate draft #2 and dismiss via card callback
      const sim2 = await rt.copilot.simulateIncomingMessage({
        chatType: "group",
        chatName: "闲聊群",
        senderName: "赵六",
        messageText: "中午吃什么？",
        sendCard: false,
      });
      const dismissResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        action: {
          value: { action: "dismiss", draftId: String(sim2.id) },
        },
      })) as { toast?: { type: string } };
      expect(dismissResp.toast?.type).toBe("info");
      expect(rt.storage.getCopilotDraft(sim2.id)?.status).toBe("dismissed");

      // Counts verify
      const listRes = await app.request("/api/copilot/drafts");
      const listJson = (await listRes.json()) as {
        items: CopilotDraftRecord[];
        counts: { total: number; sent: number; dismissed: number; digestQueued: number };
      };
      expect(listJson.counts.total).toBe(2);
      expect(listJson.counts.sent).toBe(1);
      expect(listJson.counts.dismissed).toBe(1);

      // Simulate draft #3 (low-urgency group message -> queued into digest) + quick rewrite + digest flush + dismiss_digest
      const sim3Res = await app.request("/api/copilot/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatType: "group",
          chatName: "茶水间闲聊群",
          senderName: "小陈",
          messageText: "今天下午茶到了，大家自取哈",
          sendCard: true,
          respectDigest: true,
        }),
      });
      const sim3 = ((await sim3Res.json()) as { draft: CopilotDraftRecord }).draft;
      expect(sim3.urgency).toBe("low");
      expect(sim3.digestState).toBe("queued");

      // Tone rewrite via card callback ("polite")
      const rewriteResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        action: {
          value: { action: "rewrite", style: "polite", draftId: String(sim3.id) },
        },
      })) as { toast?: { type: string; content: string }; card?: { data: { schema: string } } };
      expect(rewriteResp.toast?.type).toBe("success");
      expect(rewriteResp.toast?.content).toContain("更委婉");
      expect(rewriteResp.card?.data.schema).toBe("2.0");
      expect(rt.storage.getCopilotDraft(sim3.id)?.suggestedReply).toContain("感谢");

      // Flush digest queue (dryRun) + dismiss_digest callback
      const flushRes = await app.request("/api/copilot/digest/flush", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      });
      const flushJson = (await flushRes.json()) as { ok: boolean; count: number };
      expect(flushJson.ok).toBe(true);
      expect(flushJson.count).toBe(1);
      expect(rt.storage.getCopilotDraft(sim3.id)?.digestState).toBe("queued");

      const digestDismissResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        action: {
          value: { action: "dismiss_digest", draftIds: String(sim3.id) },
        },
      })) as { toast?: { type: string }; card?: { data: { header: { template: string } } } };
      expect(digestDismissResp.toast?.type).toBe("info");
      expect(digestDismissResp.card?.data.header.template).toBe("grey");
      expect(rt.storage.getCopilotDraft(sim3.id)?.status).toBe("dismissed");

      // Background service status endpoint
      const svcRes = await app.request("/api/system/service");
      expect(svcRes.status).toBe(200);
      const svcJson = (await svcRes.json()) as { ok: boolean; service: { pid: number; logPath: string } };
      expect(svcJson.ok).toBe(true);
      expect(svcJson.service.pid).toBeGreaterThan(0);
    } finally {
      await rt.stop();
    }
  });

  it("scans unread P2P & group messages via user identity, groups consecutive messages, and deduplicates", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();

    try {
      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试用户",
        openId: "ou_me",
        email: "me@example.com",
        scopes: [
          "offline_access",
          "im:chat:read",
          "im:chat.user_setting:read",
          "im:message:readonly",
          "im:message.p2p_msg:get_as_user",
          "im:message.group_msg:get_as_user",
          "im:message.send_as_user",
        ],
        missingScopes: [],
        requiredScopes: [],
        canSendViaOpenApi: false,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        refreshExpiresAt: null,
        hasRefreshToken: true,
        tokenValid: true,
        updatedAt: new Date().toISOString(),
      });

      vi.spyOn(rt.feishuUser, "listUserChats").mockResolvedValue([
        {
          chatId: "oc_p2p_1",
          name: "产品小王",
          chatType: "p2p",
          p2pTargetId: "ou_wang",
          external: false,
        },
      ]);

      const now = Date.now();
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([
        {
          messageId: "om_old_read",
          chatId: "oc_p2p_1",
          msgType: "text",
          text: "早上好",
          senderId: "ou_wang",
          senderType: "user",
          senderName: "产品小王",
          createdAtMs: now - 120_000,
          createdAtIso: new Date(now - 120_000).toISOString(),
          deleted: false,
          threadId: "",
        },
        {
          messageId: "om_unread_1",
          chatId: "oc_p2p_1",
          msgType: "text",
          text: "在吗？",
          senderId: "ou_wang",
          senderType: "user",
          senderName: "产品小王",
          createdAtMs: now - 30_000,
          createdAtIso: new Date(now - 30_000).toISOString(),
          deleted: false,
          threadId: "",
        },
        {
          messageId: "om_unread_2",
          chatId: "oc_p2p_1",
          msgType: "text",
          text: "紧急：上线方案需要你确认",
          senderId: "ou_wang",
          senderType: "user",
          senderName: "产品小王",
          createdAtMs: now - 10_000,
          createdAtIso: new Date(now - 10_000).toISOString(),
          deleted: false,
          threadId: "",
        },
      ]);

      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([
          ["om_old_read", true],
          ["om_unread_1", false],
          ["om_unread_2", false],
        ]),
      );

      // First scan creates 1 grouped draft anchored on om_unread_2 with combined text
      const scan1 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan1.ok).toBe(true);
      expect(scan1.unreadFound).toBe(2);
      expect(scan1.draftsCreated).toBe(1);
      expect(scan1.drafts[0].feishuMessageId).toBe("om_unread_2");
      expect(scan1.drafts[0].originalText).toContain("在吗？");
      expect(scan1.drafts[0].originalText).toContain("上线方案需要你确认");
      expect(scan1.drafts[0].urgency).toBe("high");

      // Second scan while both om_unread_1 and om_unread_2 remain unread must NOT duplicate om_unread_1
      const scan2 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan2.draftsCreated).toBe(0);

      // Default delivery mode ("web_browser") routes real drafts via FeishuWebSender
      const webSendSpy = vi
        .spyOn(rt.feishuWebSender, "sendMessageToChat")
        .mockResolvedValue({
          delivered: true,
          filledOnly: false,
          strategy: "sidebar_match",
          resolvedChatTitle: "产品小王",
          currentUrl: "https://acme.larkoffice.com/next/messenger/",
        });
      const sent = await rt.copilot.approveAndSendDraft(scan1.drafts[0].id, "马上确认！");
      expect(webSendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: "oc_p2p_1",
          chatName: "产品小王",
          text: "马上确认！\n[AI 生成]",
        }),
      );
      expect(sent.status).toBe("sent");
      expect(sent.replyMessageId).toMatch(/^web_sidebar_match_/);
    } finally {
      await rt.stop();
    }
  });

  it("validates Feishu Web URL detection and strict chat match ranking", () => {
    expect(isFeishuLoginUrl("https://accounts.feishu.cn/accounts/page/login")).toBe(true);
    expect(isFeishuLoginUrl("https://acme.larkoffice.com/next/messenger/")).toBe(false);
    expect(isFeishuMessengerUrl("https://acme.larkoffice.com/next/messenger/")).toBe(true);
    expect(isFeishuMessengerUrl("https://www.feishu.cn/messenger/")).toBe(true);
    expect(isFeishuMessengerUrl("https://accounts.larkoffice.com/login")).toBe(false);

    const best = selectBestChatMatch(
      [
        { index: 0, text: "产品小王的测试群\n最新消息" },
        { index: 1, text: "产品小王\n下午三点开会" },
      ],
      "产品小王",
    );
    expect(best?.index).toBe(1);
    expect(best?.matchType).toBe("line_exact");

    // Must not falsely match unrelated contact
    expect(
      selectBestChatMatch([{ index: 0, text: "研发架构群\n你好" }], "产品小王"),
    ).toBeNull();
  });

  it("supports OpenAI /responses fallback and keyless agy_cli / codex_cli readiness", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    try {
      // agy_cli & codex_cli require no API key once enabled
      rt.configManager.updateFromPatch({ ai: { enabled: true, provider: "agy_cli", apiKey: "" } });
      expect(rt.ai.isReady()).toBe(true);

      rt.configManager.updateFromPatch({ ai: { enabled: true, provider: "codex_cli", apiKey: "" } });
      expect(rt.ai.isReady()).toBe(true);

      // openai provider falls back seamlessly from /chat/completions to /responses and forwards reasoning effort
      rt.configManager.updateFromPatch({
        ai: {
          enabled: true,
          provider: "openai",
          baseUrl: "https://api.example.com/v1",
          apiKey: "test-key",
          model: "gpt-test-responses",
          reasoningEffort: "medium",
        },
      });
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("chat/completions unsupported", { status: 400 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              output_text: JSON.stringify({
                should_notify: true,
                urgency: "high",
                summary: "产品催促接口评审意见",
                suggested_reply: "好的，我明早 9 点半前把评审意见发你。",
                reason: "含明确截止时间",
              }),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );

      const res = await rt.ai.draftFeishuReply({
        chatName: "小王",
        chatType: "p2p",
        senderName: "小王",
        messageText: "明天上午10点前能发我评审意见吗？",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const chatPayload = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)) as Record<string, unknown>;
      expect(chatPayload.reasoning_effort).toBe("medium");
      expect(chatPayload.temperature).toBeUndefined();
      expect(String(fetchSpy.mock.calls[1][0])).toContain("/responses");
      const respPayload = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body)) as {
        reasoning?: { effort?: string };
      };
      expect(respPayload.reasoning?.effort).toBe("medium");
      expect(res.urgency).toBe("high");
      expect(res.summary).toBe("产品催促接口评审意见");
      expect(res.suggestedReply).toContain("9 点半前");
    } finally {
      await rt.stop();
    }
  });

  it("uses exact OpenAI Base URL for /models and handles HTML responses with a clear error", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    try {
      // 1) Requests exact baseUrl + /models without mutating path
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: "gpt-4o-mini" }, { id: "claude-3-7-sonnet" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const r1 = await rt.ai.listModels({
        provider: "openai",
        baseUrl: "https://api.example.com/v1/",
        apiKey: "sk-test",
      });
      expect(r1.ok).toBe(true);
      expect(r1.models).toEqual(["claude-3-7-sonnet", "gpt-4o-mini"]);
      expect(String(fetchSpy.mock.calls[0][0])).toBe("https://api.example.com/v1/models");

      // 2) Non-/v1 root endpoint returning HTML must surface a clear Chinese message (no silent URL rewriting)
      fetchSpy.mockReset();
      fetchSpy.mockResolvedValueOnce(
        new Response("<!doctype html><html><body>Web Portal</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
      );
      const r2 = await rt.ai.listModels({
        provider: "openai",
        baseUrl: "https://api.example.com",
        apiKey: "sk-test",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toBe("https://api.example.com/models");
      expect(r2.ok).toBe(false);
      expect(r2.error).toContain("网页 HTML");
      expect(r2.error).toContain("/v1");
      expect(r2.error).not.toContain("Unexpected token");
    } finally {
      await rt.stop();
    }
  });

  it("guarantees @me delivery in muted groups, thread replies, and bot mentions with configurable toggles", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    try {
      rt.configManager.updateFromPatch({
        feishuCopilot: {
          excludeMuted: true,
          scanMutedForMentions: true,
          includeThreadReplies: true,
          includeBotMentions: true,
          includeMentionAll: false,
          lowUrgencyDigestEnabled: true,
          maxNewDraftsPerScan: 1,
        },
      });

      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试用户",
        openId: "ou_me",
        email: "me@example.com",
        scopes: ["offline_access", "im:chat:read", "im:message:readonly"],
        missingScopes: [],
        requiredScopes: [],
        canSendViaOpenApi: false,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        refreshExpiresAt: null,
        hasRefreshToken: true,
        tokenValid: true,
        updatedAt: new Date().toISOString(),
      });

      // Ordinary chat comes first, muted noisy group with @me comes second;
      // maxNewDraftsPerScan=1 must still prioritize the @me group.
      vi.spyOn(rt.feishuUser, "listUserChats").mockResolvedValue([
        {
          chatId: "oc_normal_p2p",
          name: "普通单聊",
          chatType: "p2p",
          p2pTargetId: "ou_other",
          external: false,
          isMuted: false,
        },
        {
          chatId: "oc_muted_group",
          name: "免打扰大群",
          chatType: "group",
          p2pTargetId: "",
          external: false,
          isMuted: true,
        },
      ]);

      const now = Date.now();
      vi.spyOn(rt.feishuUser, "listChatMessages").mockImplementation(async (chatId) => {
        if (chatId === "oc_normal_p2p") {
          return [
            {
              messageId: "om_p2p_chatter",
              chatId,
              msgType: "text",
              text: "周末愉快",
              senderId: "ou_other",
              senderType: "user",
              senderName: "同事甲",
              createdAtMs: now - 20_000,
              createdAtIso: new Date(now - 20_000).toISOString(),
              deleted: false,
              threadId: "",
              mentionedMe: false,
              mentionedAll: false,
            },
          ];
        }
        return [
          {
            messageId: "om_muted_noise",
            chatId,
            msgType: "text",
            text: "群里日常闲聊",
            senderId: "ou_a",
            senderType: "user",
            senderName: "群友A",
            createdAtMs: now - 30_000,
            createdAtIso: new Date(now - 30_000).toISOString(),
            deleted: false,
            threadId: "",
            mentionedMe: false,
            mentionedAll: false,
          },
          {
            messageId: "om_muted_all",
            chatId,
            msgType: "text",
            text: "@所有人 下午大扫除",
            senderId: "ou_b",
            senderType: "user",
            senderName: "行政",
            createdAtMs: now - 25_000,
            createdAtIso: new Date(now - 25_000).toISOString(),
            deleted: false,
            threadId: "",
            mentionedMe: false,
            mentionedAll: true,
          },
          {
            // Old thread root created 3 hours ago, carrying threadId for reply expansion
            messageId: "om_old_root",
            chatId,
            msgType: "text",
            text: "发布故障排查讨论",
            senderId: "ou_c",
            senderType: "user",
            senderName: "架构师",
            createdAtMs: now - 3 * 3600_000,
            createdAtIso: new Date(now - 3 * 3600_000).toISOString(),
            deleted: false,
            threadId: "omt_incident_1",
            mentionedMe: false,
            mentionedAll: false,
          },
          {
            messageId: "om_bot_alert_me",
            chatId,
            msgType: "text",
            text: "@测试用户 线上服务 CPU 告警",
            senderId: "cli_alert_bot",
            senderType: "app",
            senderName: "告警机器人",
            createdAtMs: now - 15_000,
            createdAtIso: new Date(now - 15_000).toISOString(),
            deleted: false,
            threadId: "",
            mentionedMe: true,
            mentionedAll: false,
          },
        ];
      });

      vi.spyOn(rt.feishuUser, "listThreadMessages").mockResolvedValue([
        {
          messageId: "om_thread_at_me",
          chatId: "oc_muted_group",
          msgType: "text",
          text: "@测试用户 话题里帮忙确认一下日志",
          senderId: "ou_d",
          senderType: "user",
          senderName: "研发小李",
          createdAtMs: now - 10_000,
          createdAtIso: new Date(now - 10_000).toISOString(),
          deleted: false,
          threadId: "omt_incident_1",
          mentionedMe: true,
          mentionedAll: false,
        },
      ]);

      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([
          ["om_p2p_chatter", false],
          ["om_bot_alert_me", false],
          ["om_thread_at_me", false],
          ["om_muted_all", false],
        ]),
      );

      // Even if AI tries to skip / mark low, @me MUST be forced to pending + high + non-digest
      vi.spyOn(rt.ai, "draftFeishuReply").mockResolvedValue({
        shouldNotify: false,
        urgency: "low",
        summary: "测试摘要",
        suggestedReply: "收到，我马上看。",
        reason: "AI 原本想忽略",
      });

      const scan1 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan1.ok).toBe(true);
      expect(scan1.draftsCreated).toBe(1);
      const draft = scan1.drafts[0];
      expect(draft.chatId).toBe("oc_muted_group");
      expect(draft.status).toBe("pending");
      expect(draft.urgency).toBe("high");
      expect(draft.digestState).toBe("none");
      expect(draft.aiReason).toContain("[@我·免打扰群]");
      // Contains both bot @me and thread reply @me, but NOT muted noise or @all
      expect(draft.originalText).toContain("线上服务 CPU 告警");
      expect(draft.originalText).toContain("话题里帮忙确认一下日志");
      expect(draft.originalText).not.toContain("群里日常闲聊");
      expect(draft.originalText).not.toContain("下午大扫除");

      // Card 2.0 highlights @me explicitly in header
      const card = FeishuClient.buildCopilotDraftCard(draft, "feishu") as {
        header: { template: string; title: { content: string } };
      };
      expect(card.header.template).toBe("red");
      expect(card.header.title.content).toContain("🔔 @我");

      // Turning on includeMentionAll picks up @所有人 in muted group on next scan
      rt.configManager.updateFromPatch({
        feishuCopilot: { includeMentionAll: true, maxNewDraftsPerScan: 5 },
      });
      const scan2 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      const allDraft = scan2.drafts.find((d) => d.chatId === "oc_muted_group");
      expect(allDraft).toBeDefined();
      expect(allDraft?.urgency).toBe("high");
      expect(allDraft?.aiReason).toContain("[@所有人·免打扰群]");
      expect(allDraft?.originalText).toContain("下午大扫除");
    } finally {
      await rt.stop();
    }
  });

  it("prunes expired copilot drafts by TTL while keeping seen message IDs to prevent re-creation", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      const oldIso = new Date(Date.now() - 36 * 3600_000).toISOString();
      const freshIso = new Date(Date.now() - 2 * 3600_000).toISOString();

      const oldDraft = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_expired_1",
        chatId: "oc_1",
        chatName: "旧群",
        chatType: "group",
        senderId: "ou_1",
        senderName: "旧同事",
        originalText: "36小时前的消息",
        messageCreatedAt: oldIso,
        urgency: "normal",
        aiSummary: "旧摘要",
        aiReason: "",
        suggestedReply: "收到",
        editedReply: "",
        cardMessageId: "",
        replyMessageId: "",
        status: "pending",
        errorMessage: "",
        createdAt: oldIso,
        updatedAt: oldIso,
      });

      const freshDraft = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_fresh_2",
        chatId: "oc_2",
        chatName: "新群",
        chatType: "group",
        senderId: "ou_2",
        senderName: "新同事",
        originalText: "2小时前的消息",
        messageCreatedAt: freshIso,
        urgency: "normal",
        aiSummary: "新摘要",
        aiReason: "",
        suggestedReply: "好的",
        editedReply: "",
        cardMessageId: "",
        replyMessageId: "",
        status: "pending",
        errorMessage: "",
        createdAt: freshIso,
        updatedAt: freshIso,
      });

      rt.configManager.updateFromPatch({
        feishuCopilot: { draftRetentionHours: 24, pendingDraftRetentionHours: 24 },
      });

      const res = await app.request("/api/copilot/drafts/prune", { method: "POST" });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        ok: boolean;
        deleted: number;
        retentionHours: number;
        counts: { total: number };
      };
      expect(json.ok).toBe(true);
      expect(json.deleted).toBe(1);
      expect(json.retentionHours).toBe(24);
      expect(json.counts.total).toBe(1);

      expect(rt.storage.getCopilotDraft(oldDraft.id)).toBeNull();
      expect(rt.storage.getCopilotDraft(freshDraft.id)).not.toBeNull();
      // Expired draft's message ID must remain in seen table so scan will not recreate it
      expect(rt.storage.hasCopilotDraftByMessageId("om_expired_1")).toBe(true);
    } finally {
      await rt.stop();
    }
  });

  it("recommends Feishu emoji reactions for simple messages and sends reactions via card callback and REST API", async () => {
    expect(normalizeFeishuEmojiType("thumbsup")).toBe("THUMBSUP");
    expect(normalizeFeishuEmojiType("收到")).toBe("Get");
    expect(normalizeFeishuEmojiType("onit")).toBe("OnIt");
    expect(inferHeuristicReaction("导表已经修好并合入主干了")).toBe("THUMBSUP");
    expect(inferHeuristicReaction("谢谢大佬帮忙排查！")).toBe("THANKS");
    expect(inferHeuristicReaction("下午茶到了，大家自取")).toBe("Get");
    expect(inferHeuristicReaction("这里为什么会编译报错？")).toBe("");

    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      await app.request("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          feishu: {
            appId: "cli_test_app",
            appSecret: "sec_test_123456",
            receiveId: "ou_owner_1",
            receiveIdType: "open_id",
          },
        }),
      });

      // 1) Simulated simple sync message auto-suggests THUMBSUP reaction & renders primary reaction button on Card 2.0
      const sim = await rt.copilot.simulateIncomingMessage({
        chatType: "group",
        chatName: "示例研发二群",
        senderName: "示例同事甲",
        messageText: "导表好了，刚测过没问题了",
        sendCard: false,
      });
      expect(sim.suggestedReaction).toBe("THUMBSUP");

      const pendingCard = FeishuClient.buildCopilotDraftCard(sim, "feishu") as {
        body: { elements: Array<{ tag: string; text?: { content?: string } }> };
      };
      expect(
        pendingCard.body.elements.some(
          (el) => el.tag === "button" && Boolean(el.text?.content?.includes("推荐直接表情回复")),
        ),
      ).toBe(true);

      // Click react via WSClient Card 2.0 callback
      const reactResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        action: {
          value: { action: "react", emojiType: "THUMBSUP", draftId: String(sim.id) },
        },
      })) as {
        toast?: { type: string; content: string };
        card?: { data: { header: { template: string; title: { content: string } } } };
      };
      expect(reactResp.toast?.type).toBe("success");
      expect(reactResp.card?.data.header.template).toBe("green");
      expect(reactResp.card?.data.header.title.content).toContain("已表情回复");
      expect(rt.storage.getCopilotDraft(sim.id)?.reactionSent).toBe("THUMBSUP");
      expect(rt.storage.getCopilotDraft(sim.id)?.status).toBe("sent");

      // 2) Real Feishu message triggers FeishuUserClient.addMessageReactionAsUser via REST API
      const nowIso = new Date().toISOString();
      const realDraft = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_real_msg_react_1",
        chatId: "oc_group_react",
        chatName: "发布群",
        chatType: "group",
        senderId: "ou_colleague",
        senderName: "同事甲",
        originalText: "版本已顺利发布上线！",
        messageCreatedAt: nowIso,
        urgency: "normal",
        aiSummary: "版本已上线",
        aiReason: "同步通知",
        suggestedReply: "收到，辛苦！",
        suggestedReaction: "APPLAUSE",
        editedReply: "",
        cardMessageId: "",
        replyMessageId: "",
        status: "pending",
        errorMessage: "",
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const reactionSpy = vi
        .spyOn(rt.feishuUser, "addMessageReactionAsUser")
        .mockResolvedValue({ reactionId: "react_999", emojiType: "APPLAUSE" });

      const apiRes = await app.request(`/api/copilot/drafts/${realDraft.id}/react`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emojiType: "APPLAUSE" }),
      });
      expect(apiRes.status).toBe(200);
      expect(reactionSpy).toHaveBeenCalledWith("om_real_msg_react_1", "APPLAUSE");
      const updatedReal = rt.storage.getCopilotDraft(realDraft.id)!;
      expect(updatedReal.status).toBe("sent");
      expect(updatedReal.reactionSent).toBe("APPLAUSE");
      expect(updatedReal.replyMessageId).toBe("reaction_APPLAUSE_react_999");
    } finally {
      await rt.stop();
    }
  });

  it("recalls already-read and previously dismissed messages when the user adds the Typing (敲键盘) reaction", async () => {
    expect(normalizeFeishuEmojiType("敲键盘")).toBe("Typing");
    expect(normalizeFeishuEmojiType("typing")).toBe("Typing");

    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();

    try {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();

      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试用户甲",
        openId: "ou_me",
        email: "me@example.com",
        scopes: [
          "offline_access",
          "im:chat:read",
          "im:message:readonly",
          "im:message.reactions:read",
        ],
        missingScopes: [],
        requiredScopes: [],
        canSendViaOpenApi: false,
        canReactViaOpenApi: true,
        canReadReactionsViaOpenApi: true,
        expiresAt: new Date(now + 3600_000).toISOString(),
        refreshExpiresAt: null,
        hasRefreshToken: true,
        tokenValid: true,
        updatedAt: nowIso,
      });

      // Seed a previously AI-skipped/dismissed draft that the user now wants to recall with Typing
      const dismissedDraft = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_old_dismissed",
        chatId: "oc_muted_dev",
        chatName: "示例研发二群",
        chatType: "group",
        senderId: "ou_colleague",
        senderName: "示例同事甲",
        originalText: "这个配置表字段有点异常，帮看下",
        messageCreatedAt: new Date(now - 3 * 3600_000).toISOString(),
        urgency: "low",
        aiSummary: "配置表字段异常",
        aiReason: "AI 判定低噪跳过",
        suggestedReply: "收到",
        editedReply: "",
        cardMessageId: "",
        replyMessageId: "",
        status: "dismissed",
        errorMessage: "",
        createdAt: new Date(now - 3 * 3600_000).toISOString(),
        updatedAt: new Date(now - 3 * 3600_000).toISOString(),
      });

      vi.spyOn(rt.feishuUser, "listUserChats").mockResolvedValue([
        {
          chatId: "oc_muted_dev",
          name: "示例研发二群",
          chatType: "group",
          p2pTargetId: "",
          external: false,
          isMuted: true,
        },
      ]);

      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([
        {
          // Already read message from 2 hours ago (outside 60m lookback!), user JUST added Typing
          messageId: "om_read_2h_ago",
          chatId: "oc_muted_dev",
          msgType: "text",
          text: "导表报错了，帮忙查一下 DemoConfig 签名",
          senderId: "ou_engineer",
          senderType: "user",
          senderName: "示例同事甲",
          createdAtMs: now - 2 * 3600_000,
          createdAtIso: new Date(now - 2 * 3600_000).toISOString(),
          deleted: false,
          threadId: "",
        },
        {
          // Colleague (NOT me) added Typing -> must be ignored!
          messageId: "om_colleague_reacted",
          chatId: "oc_muted_dev",
          msgType: "text",
          text: "别人点了敲键盘的消息",
          senderId: "ou_other",
          senderType: "user",
          senderName: "同事乙",
          createdAtMs: now - 10_000,
          createdAtIso: new Date(now - 10_000).toISOString(),
          deleted: false,
          threadId: "",
        },
        {
          // Ancient Typing reaction from yesterday -> must be ignored!
          messageId: "om_ancient_typing",
          chatId: "oc_muted_dev",
          msgType: "text",
          text: "昨天贴过敲键盘的旧消息",
          senderId: "ou_other",
          senderType: "user",
          senderName: "同事丙",
          createdAtMs: now - 24 * 3600_000,
          createdAtIso: new Date(now - 24 * 3600_000).toISOString(),
          deleted: false,
          threadId: "",
        },
        {
          // Previously dismissed message that user now tags with Typing -> should revive!
          messageId: "om_old_dismissed",
          chatId: "oc_muted_dev",
          msgType: "text",
          text: "这个配置表字段有点异常，帮看下",
          senderId: "ou_colleague",
          senderType: "user",
          senderName: "示例同事甲",
          createdAtMs: now - 3 * 3600_000,
          createdAtIso: new Date(now - 3 * 3600_000).toISOString(),
          deleted: false,
          threadId: "",
        },
      ]);

      // All messages are ALREADY READ
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([
          ["om_read_2h_ago", true],
          ["om_colleague_reacted", true],
          ["om_ancient_typing", true],
          ["om_old_dismissed", true],
        ]),
      );

      vi.spyOn(rt.feishuUser, "batchQueryMessageReactions").mockResolvedValue(
        new Map([
          [
            "om_read_2h_ago",
            [
              {
                reactionId: "react_my_typing_1",
                emojiType: "Typing",
                operatorId: "ou_me",
                operatorType: "user",
                actionTimeMs: now - 3_000,
              },
            ],
          ],
          [
            "om_colleague_reacted",
            [
              {
                reactionId: "react_other_typing",
                emojiType: "Typing",
                operatorId: "ou_stranger",
                operatorType: "user",
                actionTimeMs: now - 3_000,
              },
            ],
          ],
          [
            "om_ancient_typing",
            [
              {
                reactionId: "react_ancient_typing",
                emojiType: "Typing",
                operatorId: "ou_me",
                operatorType: "user",
                actionTimeMs: now - 24 * 3600_000,
              },
            ],
          ],
          [
            "om_old_dismissed",
            [
              {
                reactionId: "react_my_typing_revive",
                emojiType: "Typing",
                operatorId: "ou_me",
                operatorType: "user",
                actionTimeMs: now - 2_000,
              },
            ],
          ],
        ]),
      );

      const scan1 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan1.ok).toBe(true);
      expect(scan1.reactionRecalled).toBe(2);
      expect(scan1.draftsCreated).toBe(2);

      // 1) Read message from 2h ago in muted group was recalled cleanly
      const recalledNew = scan1.drafts.find((d) => d.feishuMessageId === "om_read_2h_ago");
      expect(recalledNew).toBeDefined();
      expect(recalledNew?.status).toBe("pending");
      expect(recalledNew?.digestState).toBe("none");
      expect(recalledNew?.aiReason).toContain("[⌨️ 敲键盘·表情捞回]");

      // Card 2.0 renders dedicated indigo recall header
      const card = FeishuClient.buildCopilotDraftCard(recalledNew!, "feishu") as {
        header: { template: string; title: { content: string } };
      };
      expect(card.header.template).toBe("indigo");
      expect(card.header.title.content).toContain("⌨️ 表情捞回");

      // 2) Previously dismissed draft was revived back to pending
      const revived = rt.storage.getCopilotDraft(dismissedDraft.id)!;
      expect(revived.status).toBe("pending");
      expect(revived.aiReason).toContain("表情捞回]");

      // 3) Colleague's Typing and ancient Typing were NOT recalled
      expect(rt.storage.getCopilotDraftByMessageId("om_colleague_reacted")).toBeNull();
      expect(rt.storage.getCopilotDraftByMessageId("om_ancient_typing")).toBeNull();

      // 4) Second scan must NOT duplicate already recalled reactions
      const scan2 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan2.reactionRecalled).toBe(0);
      expect(scan2.draftsCreated).toBe(0);
    } finally {
      await rt.stop();
    }
  });
});
