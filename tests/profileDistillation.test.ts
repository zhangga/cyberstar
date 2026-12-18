import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeishuUserMessageItem } from "../src/server/core/feishuUser.js";
import {
  extractRealChatReplySamples,
  prepareChatMessagesForDistillation,
  ProfileDistiller,
} from "../src/server/core/profileDistiller.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-distill-"));
  tmpDirs.push(dir);
  return dir;
}

function makeMsg(
  partial: Partial<FeishuUserMessageItem> & { messageId: string; text: string; createdAtMs: number },
): FeishuUserMessageItem {
  return {
    chatId: "oc_chat_1",
    msgType: "text",
    senderId: "ou_other",
    senderType: "user",
    senderName: "张三",
    createdAtIso: new Date(partial.createdAtMs).toISOString(),
    deleted: false,
    threadId: "",
    ...partial,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Profile Distillation: Cleaning & Sample Extraction", () => {
  it("keeps generated suggestions and instruction commands out of both profiles and chat samples", () => {
    const rows = ["对方来信", "带标记回复 [AI 生成]", "网页副驾回复", "@助手 /ai：执行任务", "手动输入的消息"].map(
      (text, i) => makeMsg({ text, messageId: String(i), createdAtMs: 10000 + i, senderId: i ? "me" : "you" }),
    );
    const corpus = prepareChatMessagesForDistillation(rows, {
      chatType: "p2p", selfOpenId: "me", isCopilotReply: id => id === "2", commandPrefix: "/助手",
    });
    expect(corpus.transcript).not.toMatch(/带标记|网页副驾|执行任务/);
    expect(corpus.selfCount).toBe(1);
    expect(extractRealChatReplySamples(corpus.cleanedMessages, { chatType: "p2p" })).toMatchObject([
      { sourceMessageId: "4", incomingText: "对方来信", finalReply: "手动输入的消息" },
    ]);
    expect(prepareChatMessagesForDistillation(rows, { chatType: "p2p", selfName: "张三" }).selfCount).toBe(0);
  });

  it("cleans noise, reuses cached image descriptions, folds bot spam, and prioritizes self context", () => {
    const baseMs = Date.UTC(2026, 11, 10, 10, 0, 0);
    const msgs: FeishuUserMessageItem[] = [
      makeMsg({
        messageId: "m_sys",
        msgType: "system",
        text: "系统通知：张三加入了群聊",
        createdAtMs: baseMs,
      }),
      makeMsg({
        messageId: "m_del",
        deleted: true,
        text: "这条已删除",
        createdAtMs: baseMs + 1000,
      }),
      makeMsg({
        messageId: "m_sticker",
        text: "[动画表情]",
        createdAtMs: baseMs + 2000,
      }),
      // 8 bot alerts (should keep at most 3 distinct samples and fold the rest)
      ...Array.from({ length: 8 }, (_, idx) =>
        makeMsg({
          messageId: `m_bot_${idx}`,
          senderId: `cli_bot_${idx % 2}`,
          senderType: "app",
          senderName: "告警机器人",
          text: idx < 4 ? `线上监控告警 #${idx}：支付接口延迟升高` : `发布通知：v1.${idx} 已部署完成`,
          createdAtMs: baseMs + (idx + 3) * 10_000,
        }),
      ),
      makeMsg({
        messageId: "m_img",
        senderId: "ou_pm",
        senderName: "产品小王",
        text: "看下这个报错截图 [图片]",
        images: [{ messageId: "m_img", imageKey: "img_cached_1" }],
        createdAtMs: baseMs + 200_000,
      }),
      makeMsg({
        messageId: "m_self",
        senderId: "ou_me",
        senderName: "我自己",
        text: "收到，这个是网关超时配置引起的问题，我马上提 PR 修掉",
        createdAtMs: baseMs + 260_000,
      }),
    ];

    const corpus = prepareChatMessagesForDistillation(msgs, {
      chatType: "group",
      selfOpenId: "ou_me",
      selfName: "我自己",
      lookupImageCache: (key) => (key === "img_cached_1" ? "504 Gateway Timeout 截图" : null),
    });

    expect(corpus.humanCount).toBe(2);
    expect(corpus.selfCount).toBe(1);
    expect(corpus.botCount).toBe(8);
    expect(corpus.transcript).not.toContain("系统通知");
    expect(corpus.transcript).not.toContain("这条已删除");
    expect(corpus.transcript).toContain("504 Gateway Timeout 截图");
    expect(corpus.transcript).toContain("[我]: 收到，这个是网关超时配置引起的问题");
    expect(corpus.transcript).toContain("机器人/系统卡片通知已自动折叠");
    expect(corpus.statsSummary).toContain("我本人发言 1 条");
    expect(corpus.statsSummary).toContain("产品小王(1条)");
  });

  it("extracts high-signal real-chat reply pairs and deduplicates existing sourceMessageId", () => {
    const baseMs = Date.UTC(2026, 11, 10, 14, 0, 0);
    const msgs: FeishuUserMessageItem[] = [
      makeMsg({
        messageId: "p1",
        senderId: "ou_pm",
        senderName: "产品小王",
        text: "灰度白名单今天下午能放量吗？",
        createdAtMs: baseMs,
      }),
      makeMsg({
        messageId: "r1",
        senderId: "ou_me",
        senderName: "我自己",
        text: "可以，等 15 点压测数据出来我就切 20%",
        createdAtMs: baseMs + 5 * 60_000,
      }),
      makeMsg({
        messageId: "p2",
        senderId: "ou_pm",
        senderName: "产品小王",
        text: "文档链接发我一下",
        createdAtMs: baseMs + 10 * 60_000,
      }),
      makeMsg({
        messageId: "r2",
        senderId: "ou_me",
        senderName: "我自己",
        text: "https://example.com/only-link",
        createdAtMs: baseMs + 12 * 60_000,
      }),
      makeMsg({
        messageId: "p3",
        senderId: "ou_pm",
        senderName: "产品小王",
        text: "这个字段兼容老版本客户端吗？",
        createdAtMs: baseMs + 20 * 60_000,
      }),
      makeMsg({
        messageId: "r3",
        senderId: "ou_me",
        senderName: "我自己",
        text: "兼容的，默认走老字段回退逻辑，不会影响旧包",
        createdAtMs: baseMs + 22 * 60_000,
      }),
    ];

    const corpus = prepareChatMessagesForDistillation(msgs, {
      chatType: "p2p",
      selfOpenId: "ou_me",
    });

    const samples = extractRealChatReplySamples(corpus.cleanedMessages, {
      chatType: "p2p",
      maxSamples: 3,
      hasExistingSample: (mid) => mid === "r1",
    });

    // r1 deduplicated, r2 skipped as pure URL -> only r3 remains
    expect(samples).toHaveLength(1);
    expect(samples[0].sourceMessageId).toBe("r3");
    expect(samples[0].incomingText).toContain("兼容老版本");
    expect(samples[0].finalReply).toContain("默认走老字段回退逻辑");
  });
});

describe("Profile Distillation: Storage Layering & Dual-Profile Prompt Injection", () => {
  it("preserves manual fields when saving AI distilled profiles and injects both group + speaker profiles", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    try {
      // 1) User manually configures a strict tone preference for boss/PM (P2P)
      rt.storage.upsertContactProfile({
        chatId: "oc_p2p_wang",
        openId: "ou_wang",
        contactName: "王明",
        chatType: "p2p",
        relationship: "直属主管",
        tonePreference: "结论先行、简短克制，不用波浪号",
        notes: "发版风险必须提前同步",
      });

      // 2) AI distillation saves auto fields on the same contact -> manual fields MUST NOT be overwritten
      const updatedP2P = rt.storage.saveDistilledContactProfile({
        chatId: "oc_p2p_wang",
        openId: "ou_wang",
        contactName: "王明",
        chatType: "p2p",
        autoRelationship: "团队负责人",
        autoTonePreference: "偏正式直接",
        autoSummary: "长期主导支付网关架构演进与线上稳定性治理",
        profileMeta: {
          topics: ["支付网关", "灰度发布"],
          jargon: ["切流=灰度比例调整"],
          recentFocus: "Q4 对账改造",
          recentFocusUpdatedAt: "2026-12-16",
          suggestedProjects: [],
          confidence: "high",
          addressingStyle: "直接说事不寒暄",
          communicationTips: ["涉及排期直接给具体时间节点"],
        },
        pinForDistill: true,
        lastDistilledMsgTs: 1700000000000,
        analyzedMessageCount: 42,
      });

      expect(updatedP2P.relationship).toBe("直属主管");
      expect(updatedP2P.tonePreference).toBe("结论先行、简短克制，不用波浪号");
      expect(updatedP2P.notes).toBe("发版风险必须提前同步");
      expect(updatedP2P.autoSummary).toContain("支付网关架构演进");
      expect(updatedP2P.pinnedForDistill).toBe(true);
      expect(updatedP2P.distillVersion).toBe(1);

      // 3) AI distills a group chat profile
      rt.storage.saveDistilledContactProfile({
        chatId: "oc_group_pay",
        contactName: "核心支付研发群",
        chatType: "group",
        autoRelationship: "核心研发排障与发版协作群",
        autoTonePreference: "直接给定位结论和代码路径",
        autoSummary: "负责交易网关日常研发协作、压测与线上问题排查",
        profileMeta: {
          topics: ["网关", "压测"],
          jargon: ["回滚=切回旧版镜像"],
          recentFocus: "双十二压测扩容",
          recentFocusUpdatedAt: "2026-12-16",
          suggestedProjects: [],
          confidence: "high",
          groupRole: "核心研发排障与发版协作群",
          myRoleInGroup: "网关侧主程",
          replyPolicyHint: "仅明确@我或涉及网关模块且有明确结论时简洁回复",
          keyMembers: [
            { name: "王明", role: "技术负责人" },
            { name: "李四", role: "QA 测试" },
          ],
        },
        pinForDistill: true,
        lastDistilledMsgTs: 1700000000000,
        analyzedMessageCount: 85,
      });

      // 4) Group draft context injects BOTH group profile AND speaker profile (matched via open_id even if group nickname differs!)
      const ctx = rt.memory.buildDraftMemoryContext({
        chatId: "oc_group_pay",
        chatName: "核心支付研发群",
        chatType: "group",
        senderId: "ou_wang",
        senderName: "王明(群昵称)",
        messageText: "@我 网关压测回滚预案准备好了吗？",
      });

      expect(ctx.contactProfile?.chatType).toBe("group");
      expect(ctx.speakerProfile?.openId).toBe("ou_wang");
      expect(ctx.promptBlock).toContain("【常用群画像（核心支付研发群）】");
      expect(ctx.promptBlock).toContain("核心研发排障与发版协作群");
      expect(ctx.promptBlock).toContain("网关侧主程");
      expect(ctx.promptBlock).toContain("王明(技术负责人)");
      expect(ctx.promptBlock).toContain("【当前发言人画像（王明）】");
      expect(ctx.promptBlock).toContain("直属主管");
      expect(ctx.promptBlock).toContain("结论先行、简短克制，不用波浪号");

      // 5) Clearing AI profile preserves manual fields
      const cleared = rt.storage.updateContactProfile(updatedP2P.id, { clearAutoProfile: true });
      expect(cleared?.autoSummary).toBe("");
      expect(cleared?.distillVersion).toBe(0);
      expect(cleared?.relationship).toBe("直属主管");
      expect(cleared?.tonePreference).toBe("结论先行、简短克制，不用波浪号");

      // 6) Backup export & restore preserves AI profile fields cleanly
      const exported = rt.storage.exportMemoryBackupData();
      const rt2 = new CyberStarRuntime({ dataDir: makeTmpDir() });
      await rt2.start();
      try {
        rt2.storage.importMemoryBackupData(exported, "replace");
        const restoredGroup = rt2.storage.findContactProfile({ chatId: "oc_group_pay" });
        expect(restoredGroup?.autoRelationship).toBe("核心研发排障与发版协作群");
        expect(restoredGroup?.pinnedForDistill).toBe(true);
        expect(restoredGroup?.profileMeta.myRoleInGroup).toBe("网关侧主程");
        expect(restoredGroup?.profileMeta.keyMembers?.length).toBe(2);
      } finally {
        await rt2.stop();
      }
    } finally {
      await rt.stop();
    }
  });
});

describe("Profile Distillation: Cold-Start Batch, Incremental Rollup, Scheduling & APIs", () => {
  it("runs cold-start on user-specified chats, enforces incremental thresholds, and supports scheduled runs", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      const nowMs = Date.now();
      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "我自己",
        openId: "ou_me",
        email: "me@example.com",
        scopes: [],
        missingScopes: [],
        requiredScopes: [],
        canSendViaOpenApi: true,
        expiresAt: new Date(nowMs + 3600_000).toISOString(),
        refreshExpiresAt: new Date(nowMs + 86400_000).toISOString(),
        hasRefreshToken: true,
        tokenValid: true,
        updatedAt: new Date(nowMs).toISOString(),
      });

      vi.spyOn(rt.feishuUser, "listChatsForProfileDiscovery").mockResolvedValue([
        {
          chatId: "oc_group_core",
          name: "核心服务端群",
          chatType: "group",
          p2pTargetId: "",
          external: false,
          isMuted: true,
        },
        {
          chatId: "oc_p2p_alice",
          name: "Alice",
          chatType: "p2p",
          p2pTargetId: "ou_alice",
          external: false,
          isMuted: false,
        },
        {
          chatId: "oc_group_lurker",
          name: "千人大水群",
          chatType: "group",
          p2pTargetId: "",
          external: false,
          isMuted: false,
        },
      ]);

      const historyByChat = new Map<string, FeishuUserMessageItem[]>([
        [
          "oc_group_core",
          [
            makeMsg({
              messageId: "g1",
              chatId: "oc_group_core",
              senderId: "ou_alice",
              senderName: "Alice",
              text: "@我自己 支付回调的幂等键今天上线前再核对一下",
              mentionedMe: true,
              createdAtMs: nowMs - 3 * 86_400_000,
            }),
            makeMsg({
              messageId: "g2",
              chatId: "oc_group_core",
              senderId: "ou_me",
              senderName: "我自己",
              parentId: "g1",
              text: "已核对，order_id + channel 联合唯一索引已经合入主干",
              createdAtMs: nowMs - 3 * 86_400_000 + 120_000,
            }),
            makeMsg({
              messageId: "g3",
              chatId: "oc_group_core",
              senderId: "ou_bob",
              senderName: "Bob",
              text: "测试环境回归全绿，可以走发布流程",
              createdAtMs: nowMs - 2 * 86_400_000,
            }),
          ],
        ],
        [
          "oc_p2p_alice",
          [
            makeMsg({
              messageId: "a1",
              chatId: "oc_p2p_alice",
              senderId: "ou_alice",
              senderName: "Alice",
              text: "下周需求评审的接口文档啥时候能发我？",
              createdAtMs: nowMs - 2 * 86_400_000,
            }),
            makeMsg({
              messageId: "a2",
              chatId: "oc_p2p_alice",
              senderId: "ou_me",
              senderName: "我自己",
              text: "周五下午 4 点前发你，顺便标注好兼容性注意点",
              createdAtMs: nowMs - 2 * 86_400_000 + 180_000,
            }),
          ],
        ],
        [
          "oc_group_lurker",
          Array.from({ length: 20 }, (_, i) =>
            makeMsg({
              messageId: `lk_${i}`,
              chatId: "oc_group_lurker",
              senderId: `ou_stranger_${i}`,
              senderName: `路人${i}`,
              text: `下午茶到了大家快去拿 ${i}`,
              createdAtMs: nowMs - (20 - i) * 60_000,
            }),
          ),
        ],
      ]);

      vi.spyOn(rt.feishuUser, "listChatMessagesHistory").mockImplementation(
        async (chatId, opts) => {
          const all = (historyByChat.get(chatId) ?? []).filter(
            (m) => m.createdAtMs >= opts.startTimeMs,
          );
          const latestMessageTs = all.reduce((mx, m) => Math.max(mx, m.createdAtMs), 0);
          return {
            messages: all,
            latestMessageTs,
            truncated: false,
            pagesFetched: 1,
          };
        },
      );

      vi.spyOn(rt.ai, "isReady").mockReturnValue(true);
      const distillSpy = vi.spyOn(rt.ai, "distillChatProfile").mockImplementation(async (inp) => {
        if (inp.chatType === "group") {
          return {
            autoRelationship: "服务端发版与研发协作群",
            autoTonePreference: "直接给技术结论与进度状态",
            autoSummary: "服务端核心开发与测试沟通发版与上线核对",
            profileMeta: {
              topics: ["支付回调", "发布流程"],
              jargon: [],
              recentFocus: "幂等键上线核对",
              recentFocusUpdatedAt: "2026-12-16",
              suggestedProjects: [],
              confidence: "high",
              groupRole: "服务端发版与研发协作群",
              myRoleInGroup: "后端接口负责人",
              replyPolicyHint: "涉及支付回调或明确@我时给出精确状态",
              keyMembers: [
                { name: "Alice", role: "产品/需求对接" },
                { name: "Bob", role: "测试回归" },
              ],
            },
            confidence: "high",
          };
        }
        return {
          autoRelationship: "产品搭档",
          autoTonePreference: "清晰直接，主动附带交付时间与注意事项",
          autoSummary: "共同推进接口需求评审与兼容性确认",
          profileMeta: {
            topics: ["需求评审", "接口文档"],
            jargon: [],
            recentFocus: "下周需求评审",
            recentFocusUpdatedAt: "2026-12-16",
            suggestedProjects: [],
            confidence: "high",
            addressingStyle: "直接交流不寒暄",
            communicationTips: ["交付文档时明确给出时间点"],
          },
          confidence: "high",
        };
      });

      // 1) GET /api/memory/profiles/candidates returns available chats including muted group
      const candRes = await app.request("/api/memory/profiles/candidates?includeMuted=1");
      expect(candRes.status).toBe(200);
      const candJson = (await candRes.json()) as {
        ok: boolean;
        items: Array<{ chatId: string; isMuted: boolean }>;
      };
      expect(candJson.ok).toBe(true);
      expect(candJson.items.some((c) => c.chatId === "oc_group_core" && c.isMuted)).toBe(true);
      expect(candJson.items.some((c) => c.chatId === "oc_p2p_alice")).toBe(true);

      // 2) Cold-start batch distillation via HTTP API (specifying both chats + enabling periodic refresh)
      const distiller = new ProfileDistiller(
        rt.configManager,
        rt.storage,
        rt.ai,
        rt.feishuUser,
        rt.bus,
        rt.projects,
        undefined,
        { interChatDelayMs: 0, pageDelayMs: 0 },
      );

      const coldJob = await distiller.runBatchJobNow({
        targets: [
          { chatId: "oc_group_core", contactName: "核心服务端群", chatType: "group" },
          {
            chatId: "oc_p2p_alice",
            contactName: "Alice",
            chatType: "p2p",
            openId: "ou_alice",
          },
        ],
        mode: "rebuild",
        lookbackDays: 30,
        pinSelected: true,
        importSamples: true,
        enableAutoDistill: true,
      });

      expect(coldJob.status).toBe("completed");
      expect(coldJob.succeeded).toBe(2);
      expect(coldJob.failed).toBe(0);
      expect(rt.configManager.config.memory.autoDistillProfiles).toBe(true);

      // Verify both profiles & extracted real-chat reply samples persisted
      const groupProf = rt.storage.findContactProfile({ chatId: "oc_group_core" });
      const aliceProf = rt.storage.findContactProfile({ chatId: "oc_p2p_alice" });
      expect(groupProf?.pinnedForDistill).toBe(true);
      expect(groupProf?.autoRelationship).toBe("服务端发版与研发协作群");
      expect(aliceProf?.openId).toBe("ou_alice");
      expect(aliceProf?.autoRelationship).toBe("产品搭档");

      const samples = rt.storage.listReplySamples({ limit: 20 });
      expect(samples.some((s) => s.sourceMessageId === "g2")).toBe(true);
      expect(samples.some((s) => s.sourceMessageId === "a2")).toBe(true);

      // 3) Recall preview HTTP endpoint returns BOTH group + speaker profiles
      const previewRes = await app.request("/api/memory/recall-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId: "oc_group_core",
          chatName: "核心服务端群",
          chatType: "group",
          senderId: "ou_alice",
          senderName: "Alice",
          messageText: "回调幂等键进展如何？",
        }),
      });
      const previewJson = (await previewRes.json()) as {
        ok: boolean;
        promptBlock: string;
        contactProfile: { chatId: string } | null;
        speakerProfile: { openId: string } | null;
      };
      expect(previewJson.ok).toBe(true);
      expect(previewJson.contactProfile?.chatId).toBe("oc_group_core");
      expect(previewJson.speakerProfile?.openId).toBe("ou_alice");
      expect(previewJson.promptBlock).toContain("【常用群画像（核心服务端群）】");
      expect(previewJson.promptBlock).toContain("【当前发言人画像（Alice）】");

      // 4) Incremental mode right after cold-start -> 0 new messages -> skipped with ZERO LLM calls
      const callsBeforeInc = distillSpy.mock.calls.length;
      const incSkipJob = await distiller.runBatchJobNow({
        targets: [{ chatId: "oc_group_core", contactName: "核心服务端群", chatType: "group" }],
        mode: "incremental",
        enforceMinThreshold: true,
      });
      expect(incSkipJob.skipped).toBe(1);
      expect(incSkipJob.succeeded).toBe(0);
      expect(distillSpy.mock.calls.length).toBe(callsBeforeInc);

      // 5) Scheduled distillation skips unpinned lurker-only group (`oc_group_lurker` has 0 self messages)
      // and respects cooldown on already-distilled pinned chats
      const lateNight = new Date();
      lateNight.setHours(23, 30, 0, 0);
      const ran = await distiller.maybeRunScheduledDistillation(lateNight, {
        awaitCompletion: true,
      });
      expect(ran).toBe(true);
      const schedStatus = distiller.getJobStatus();
      const lurkerItem = schedStatus?.items.find((i) => i.chatId === "oc_group_lurker");
      expect(lurkerItem?.status).toBe("skipped");
      expect(lurkerItem?.reason).toContain("无本人发言");
      // Still zero new LLM calls because pinned chats are within 5-day cooldown and lurker group was skipped
      expect(distillSpy.mock.calls.length).toBe(callsBeforeInc);

      // 6) Running scheduled again on the same day is a no-op (daily idempotency guard)
      const ranTwice = await distiller.maybeRunScheduledDistillation(lateNight, {
        awaitCompletion: true,
      });
      expect(ranTwice).toBe(false);
    } finally {
      await rt.stop();
    }
  });

  it("strips /ai commands, skips self-DM & app-only P2P, isolates samples, recalls cross-chat jargon, and boosts suggestedProjects accurately", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();

    try {
      const nowMs = Date.now();
      // 1) `/ai` trigger command sent by self is filtered from corpus and reply samples
      const corpus = prepareChatMessagesForDistillation(
        [
          makeMsg({
            messageId: "m_in_1",
            senderId: "ou_peer",
            senderName: "示例同事辛",
            text: "你是不是做了个自动托管工具？",
            createdAtMs: nowMs - 300_000,
          }),
          makeMsg({
            messageId: "m_cmd_self",
            senderId: "ou_me",
            senderName: "我自己",
            text: "/ai 给示例同事辛介绍一下你的功能",
            createdAtMs: nowMs - 240_000,
          }),
          makeMsg({
            messageId: "m_real_self",
            senderId: "ou_me",
            senderName: "我自己",
            text: "对，做了个自动托管的，刚跑通第一版",
            createdAtMs: nowMs - 180_000,
          }),
        ],
        {
          chatType: "p2p",
          selfOpenId: "ou_me",
          commandPrefix: "/ai",
        },
      );
      expect(corpus.transcript).not.toContain("/ai 给示例同事辛介绍一下");
      expect(corpus.humanOtherCount).toBe(1);
      expect(corpus.selfCount).toBe(1);

      // 2) Legacy `/ai` sample in DB is filtered out at recall time, and >=2 direct samples block cross-group leakage
      rt.storage.insertReplySample({
        chatId: "oc_group_a",
        chatName: "研发群A",
        chatType: "group",
        contactName: "研发群A",
        incomingText: "发个命令",
        aiDraft: "",
        finalReply: "/ai 查一下日志",
        wasEdited: false,
        draftId: 0,
      });
      rt.storage.insertReplySample({
        chatId: "oc_group_a",
        chatName: "研发群A",
        chatType: "group",
        contactName: "研发群A",
        incomingText: "这个合入有风险吗",
        aiDraft: "",
        finalReply: "@示例同事己 没风险，只改了协议定义",
        wasEdited: false,
        draftId: 0,
      });
      rt.storage.insertReplySample({
        chatId: "oc_group_a",
        chatName: "研发群A",
        chatType: "group",
        contactName: "研发群A",
        incomingText: "单号发下",
        aiDraft: "",
        finalReply: "@示例同事己 svn 1001",
        wasEdited: false,
        draftId: 0,
      });
      rt.storage.insertReplySample({
        chatId: "oc_group_b",
        chatName: "IT值班群B",
        chatType: "group",
        contactName: "IT值班群B",
        incomingText: "域名发一下",
        aiDraft: "",
        finalReply: "status.example.com",
        wasEdited: false,
        draftId: 0,
      });

      const directA = rt.storage.findReplySamplesForContext({
        chatId: "oc_group_a",
        contactName: "研发群A",
        chatType: "group",
        limit: 4,
      });
      expect(directA).toHaveLength(2);
      expect(directA.every((s) => s.chatId === "oc_group_a")).toBe(true);
      expect(directA.some((s) => s.finalReply.startsWith("/ai"))).toBe(false);

      // 3) Cross-session team jargon recall + no premature truncation + suggestedProjects routing without false short-token hits
      const repoDir1 = path.join(makeTmpDir(), "cyberstar");
      const repoDir2 = path.join(makeTmpDir(), "demo-worker");
      fs.mkdirSync(path.join(repoDir1, "src"), { recursive: true });
      fs.mkdirSync(path.join(repoDir2, "internal", "processor"), { recursive: true });
      fs.writeFileSync(path.join(repoDir1, "src", "feishuAuth.ts"), "export function checkOAuth() {}\n");
      fs.writeFileSync(
        path.join(repoDir2, "internal", "processor", "processor.go"),
        "func processorSessionID() {}\n",
      );
      rt.projects.addAndIndexProject({ rootPath: repoDir1, name: "cyberstar", aliases: ["cyberstar"] });
      rt.projects.addAndIndexProject({ rootPath: repoDir2, name: "demo-worker", aliases: ["DS"] });

      rt.storage.saveDistilledContactProfile({
        chatId: "oc_p2p_ops",
        openId: "ou_ops",
        contactName: "示例同事庚",
        chatType: "p2p",
        autoRelationship: "网络探测协作方",
        autoTonePreference: "直接简洁",
        autoSummary: "负责网络延迟探测",
        profileMeta: {
          topics: ["延迟探测"],
          jargon: ["udpping=基于UDP的延迟探测服务", "GA=全球加速入口"],
          recentFocus: "",
          suggestedProjects: [],
          confidence: "high",
        },
        lastDistilledMsgTs: nowMs,
        analyzedMessageCount: 40,
      });

      rt.storage.saveDistilledContactProfile({
        chatId: "oc_p2p_peer",
        openId: "ou_peer",
        contactName: "示例同事辛",
        chatType: "p2p",
        autoRelationship: "AI 工具交流同事",
        autoTonePreference: "十几字短句，直接回答",
        autoSummary: "常交流 AI 编程工具、飞书登录权限与 CyberStar 自动托管设计",
        profileMeta: {
          topics: ["飞书登录与应用权限", "AI 编程工具"],
          jargon: ["SSO=飞书单点登录", "池子=模型调用资源"],
          recentFocus: "交流 CyberStar 飞书托管防滥用机制",
          recentFocusUpdatedAt: "2026-12-16",
          suggestedProjects: ["cyberstar"],
          confidence: "high",
          addressingStyle: "直接说事不加称呼",
          communicationTips: ["先给结论，不确定时先反问确认"],
        },
        lastDistilledMsgTs: nowMs,
        analyzedMessageCount: 120,
      });

      const peerCtx = rt.memory.buildDraftMemoryContext({
        chatId: "oc_p2p_peer",
        chatName: "示例同事辛",
        chatType: "p2p",
        senderId: "ou_peer",
        senderName: "示例同事辛",
        messageText: "飞书登录权限和 SSO 以及 GA 入口这块怎么控的？",
      });
      // Full profile retained (jargon + communicationTips + recentFocus NOT truncated!)
      expect(peerCtx.promptBlock).toContain("SSO=飞书单点登录");
      expect(peerCtx.promptBlock).toContain("沟通要点：先给结论");
      expect(peerCtx.promptBlock).toContain("近期关注：交流 CyberStar 飞书托管防滥用机制");
      // Cross-session jargon `GA=全球加速入口` recalled from 示例同事庚's profile!
      expect(peerCtx.promptBlock).toContain("【团队常用术语参考（跨会话自动召回）】");
      expect(peerCtx.promptBlock).toContain("GA=全球加速入口");
      // Project routing hits `cyberstar` via profile suggestedProjects and does NOT falsely match `demo-worker` (`processor` != `sso`)
      expect(peerCtx.matchedProjects.map((h) => h.project.name)).toContain("cyberstar");
      expect(peerCtx.matchedProjects.map((h) => h.project.name)).not.toContain("demo-worker");

      // Casual off-topic chat ("中午吃啥？") does NOT falsely trigger `cyberstar` project lookup
      const casualCtx = rt.memory.buildDraftMemoryContext({
        chatId: "oc_p2p_peer",
        chatName: "示例同事辛",
        chatType: "p2p",
        senderId: "ou_peer",
        senderName: "示例同事辛",
        messageText: "中午吃啥？",
      });
      expect(casualCtx.matchedProjects).toHaveLength(0);

      // 4) Self-DM excluded from candidates, and app-only P2P skipped during scheduled run
      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "我自己",
        openId: "ou_me",
        email: "me@example.com",
        scopes: [],
        missingScopes: [],
        requiredScopes: [],
        canSendViaOpenApi: true,
        expiresAt: new Date(nowMs + 3600_000).toISOString(),
        refreshExpiresAt: new Date(nowMs + 86400_000).toISOString(),
        hasRefreshToken: true,
        tokenValid: true,
        updatedAt: new Date(nowMs).toISOString(),
      });
      vi.spyOn(rt.feishuUser, "listChatsForProfileDiscovery").mockResolvedValue([
        {
          chatId: "oc_self_dm",
          name: "我自己",
          chatType: "p2p",
          p2pTargetId: "ou_me",
          external: false,
          isMuted: false,
        },
        {
          chatId: "oc_app_alert",
          name: "审批通知",
          chatType: "p2p",
          p2pTargetId: "ou_app_1",
          external: false,
          isMuted: false,
        },
      ]);
      vi.spyOn(rt.feishuUser, "listChatMessagesHistory").mockResolvedValue({
        messages: Array.from({ length: 12 }, (_, idx) =>
          makeMsg({
            messageId: `app_${idx}`,
            chatId: "oc_app_alert",
            senderId: "cli_app_approval",
            senderType: "app",
            senderName: "审批",
            text: `审批单 #${idx} 已通过`,
            createdAtMs: nowMs - (12 - idx) * 60_000,
          }),
        ),
        latestMessageTs: nowMs,
        truncated: false,
        pagesFetched: 1,
      });
      vi.spyOn(rt.ai, "isReady").mockReturnValue(true);
      const distillSpy = vi.spyOn(rt.ai, "distillChatProfile");

      const distiller = new ProfileDistiller(
        rt.configManager,
        rt.storage,
        rt.ai,
        rt.feishuUser,
        rt.bus,
        rt.projects,
        undefined,
        { interChatDelayMs: 0, pageDelayMs: 0 },
      );

      const candidates = await distiller.listCandidateChats();
      expect(candidates.some((c) => c.chatId === "oc_self_dm")).toBe(false);

      const appSkipJob = await distiller.runBatchJobNow({
        targets: [{ chatId: "oc_app_alert", contactName: "审批通知", chatType: "p2p", openId: "ou_app_1" }],
        mode: "incremental",
        skipNonHumanP2P: true,
      });
      expect(appSkipJob.skipped).toBe(1);
      expect(appSkipJob.items[0].reason).toContain("非真人联系人");
      expect(distillSpy).not.toHaveBeenCalled();
    } finally {
      await rt.stop();
    }
  });
});
