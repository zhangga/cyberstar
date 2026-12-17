import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectActionableDraftHint,
  detectAiCommandTaskMode,
  parseAgyJsonOutput,
  parseCodexJsonlLine,
} from "../src/server/core/aiCommandRunner.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import { resolveWindowsNodeBinary } from "../src/server/core/security.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { Storage } from "../src/server/storage.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix = "cyberstar-action-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows handle release delay
    }
  }
});

describe("Two-Phase Confirm-Before-Write Action Execution", () => {
  it("accurately classifies action vs code task modes and actionable draft hints", () => {
    const assetMsg =
      "@所有人 请在示例资产盘点表的第五列更新设备状态。\n" +
      "[示例设备台账.feishu-bitable](https://acme.larkoffice.com/base/DemoBase01?from=from_copylink)";

    expect(
      detectAiCommandTaskMode({
        instruction: `帮我完成这个盘点：${assetMsg}`,
        projectNames: ["cyberstar", "demo-server"],
        hasLocalProjects: true,
      }),
    ).toBe("action");

    expect(
      detectAiCommandTaskMode({
        instruction: "把 SampleConfigChecker.java 里的编译报错修复并跑单测",
        projectNames: ["cyberstar", "demo-server"],
        hasLocalProjects: true,
      }),
    ).toBe("code");

    expect(
      detectAiCommandTaskMode({
        instruction: "帮我检查一下 demo-server 的最新提交",
        projectNames: ["cyberstar", "demo-server"],
        hasLocalProjects: true,
      }),
    ).toBe("code");

    expect(
      detectAiCommandTaskMode({
        instruction: "[action] 帮我建一个飞书任务提醒明天开会",
        projectNames: ["cyberstar"],
        hasLocalProjects: true,
      }),
    ).toBe("action");

    expect(
      detectAiCommandTaskMode({
        instruction: "帮我查一下今天的安排",
        projectNames: [],
        hasLocalProjects: false,
      }),
    ).toBe("action");

    const hint = detectActionableDraftHint(assetMsg);
    expect(hint.actionable).toBe(true);
    expect(hint.label).toBe("多维表格");

    const codeHint = detectActionableDraftHint("帮我看下 SampleConfigChecker.java 编译报错");
    expect(codeHint.actionable).toBe(false);
  });

  it("runs Phase 1 read-only plan, parks in awaiting_confirm even under auto_commit_and_push, and executes Phase 2 only after explicit confirmation", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      rt.configManager.updateFromPatch({
        feishu: {
          domain: "feishu",
          appId: "cli_test_app",
          appSecret: "secret_test",
          receiveId: "ou_owner_1",
          receiveIdType: "open_id",
        },
        aiCommand: {
          enabled: true,
          engine: "codex_cli",
          // Even if code commitMode is aggressive, external actions MUST STILL wait for explicit confirmation!
          commitMode: "auto_commit_and_push",
          allowDirectCommitKeyword: true,
          allowExternalActionExecution: true,
        },
      });

      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试用户甲",
        openId: "ou_owner_1",
        email: "owner@example.com",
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

      const sentCards: Array<Record<string, unknown>> = [];
      const patchedCards: Array<{ msgId: string; card: Record<string, unknown> }> = [];
      vi.spyOn(rt.feishu, "sendCard").mockImplementation(async (card) => {
        sentCards.push(card);
        return "om_action_card_1";
      });
      vi.spyOn(rt.feishu, "patchCard").mockImplementation(async (msgId, card) => {
        patchedCards.push({ msgId, card });
      });

      const cliSpy = vi
        .spyOn(rt.aiCommands, "runLocalCliAgent")
        .mockResolvedValueOnce({
          sessionId: "thr_phase1_asset_001",
          text: JSON.stringify({
            summary: "已核验本人名下 2 项资产均在本机在用，拟更新第 5 列为「继续使用」",
            analysis: "已读取台账并实测本机的台式电脑与 2K 显示器均在线使用中。",
            verification: "lark-cli 只读查表 + 本机 WMI 硬件核验",
            needs_write_confirmation: true,
            action_plan: {
              title: "批量更新团队资产台账第 5 列「确认资产状态」",
              target_summary: "飞书多维表格 base=DemoBase01 table=tblDemo01",
              risk_level: "medium",
              tool_hint: "lark-cli",
              changes: [
                {
                  item: "DEMO-001 · PC主机 (rec_1)",
                  before: "(空)",
                  after: "继续使用",
                  reason: "台式电脑正在使用",
                },
                {
                  item: "DEMO-002 · 2K显示器 (rec_2)",
                  before: "(空)",
                  after: "继续使用",
                  reason: "外接显示器已点亮",
                },
              ],
              execution_steps: [
                "调用 lark-cli base +record-batch-update 更新 rec_1、rec_2 第 5 列",
                "调用 lark-cli base +record-list 回读验收",
              ],
              warnings: ["请核对 DEMO-002 是否计划归还"],
            },
            suggested_chat_reply: "已核对本人资产并完成第五列状态更新～",
          }),
        })
        .mockResolvedValueOnce({
          sessionId: "thr_phase1_asset_001",
          text: JSON.stringify({
            ok: true,
            summary: "已按补充意见更新 2 条资产记录并回读验收通过",
            result_detail: "已通过 lark-cli 批量写入 2 条记录并回读核对一致。",
            verification: "回读 rec_1=继续使用，rec_2=计划归还",
            executed_items: ["DEMO-001 -> 继续使用", "DEMO-002 -> 计划归还"],
            suggested_chat_reply: "已完成本人名下 2 项资产盘点与状态更新。",
          }),
        });

      const created = await rt.aiCommands.enqueueCommand({
        feishuMessageId: "om_asset_cmd_1",
        sourceChannel: "ws_event",
        chatId: "oc_bot_dm",
        chatName: "CyberStar 机器人",
        chatType: "p2p",
        isBotDm: true,
        rawText:
          "/ai 请帮我完成年度资产盘点并直接提交 https://acme.larkoffice.com/base/DemoBase01",
        sendCard: true,
      });
      expect(created).not.toBeNull();
      expect(created!.taskMode).toBe("action");

      await rt.aiCommands.waitForIdle();

      // Phase 1 must have run in `plan` mode ONLY, parked in awaiting_confirm!
      expect(cliSpy).toHaveBeenCalledTimes(1);
      expect(cliSpy.mock.calls[0]?.[0].mode).toBe("plan");
      expect(cliSpy.mock.calls[0]?.[0].prompt).toContain("测试用户甲");
      // Must NOT leak CyberStar's app-scoped open_id into lark-cli action prompts (prevents cross-app open_id mismatch!)
      expect(cliSpy.mock.calls[0]?.[0].prompt).not.toContain("ou_owner_1");
      expect(cliSpy.mock.calls[0]?.[0].prompt).toContain("lark-cli whoami");
      expect(cliSpy.mock.calls[0]?.[0].prompt).not.toMatch(/bytedcli|gamecli|ByteDoc|Meego/i);

      const planned = rt.storage.getAiCommand(created!.id)!;
      expect(planned.status).toBe("awaiting_confirm");
      expect(planned.actionExecuted).toBe(false);
      expect(planned.actionPlan?.changes).toHaveLength(2);
      expect(planned.cardMessageId).toBe("om_action_card_1");
      expect(planned.agentSessionId).toBe("thr_phase1_asset_001");
      expect(planned.turnCount).toBe(1);

      // Verify Feishu confirmation card contains confirm button and action_user_note form
      const confirmCardJson = JSON.stringify(FeishuClient.buildAiCommandCard(planned, "feishu"));
      expect(confirmCardJson).toContain("待确认执行");
      expect(confirmCardJson).toContain(`btn_aicmd_exec_${planned.id}`);
      expect(confirmCardJson).toContain("action_user_note");
      expect(confirmCardJson).toContain("DEMO-001");

      // Security check 1: Stranger cannot trigger Phase 2 via card callback
      const strangerResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_stranger" },
        context: { open_message_id: "om_action_card_1" },
        action: {
          name: `btn_aicmd_exec_${planned.id}`,
          form_value: { action_user_note: "越权执行" },
        },
      })) as { toast?: { type: string } };
      expect(strangerResp.toast?.type).toBe("warning");
      expect(cliSpy).toHaveBeenCalledTimes(1);

      // Security check 2: Mismatched card message ID is rejected
      const mismatchResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        context: { open_message_id: "om_wrong_card" },
        action: {
          name: `btn_aicmd_exec_${planned.id}`,
          form_value: { action_user_note: "" },
        },
      })) as { toast?: { type: string } };
      expect(mismatchResp.toast?.type).toBe("warning");
      expect(cliSpy).toHaveBeenCalledTimes(1);

      // Security check 3: Disabling allowExternalActionExecution blocks execution
      rt.configManager.updateFromPatch({ aiCommand: { allowExternalActionExecution: false } });
      const blockedApiRes = await app.request(`/api/ai-commands/${planned.id}/execute-action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userNote: "执行" }),
      });
      expect(blockedApiRes.status).toBe(400);
      expect(cliSpy).toHaveBeenCalledTimes(1);
      rt.configManager.updateFromPatch({ aiCommand: { allowExternalActionExecution: true } });

      // Owner confirms via Feishu Card 2.0 form with a per-item adjustment note
      const confirmResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        context: { open_message_id: "om_action_card_1" },
        action: {
          name: `btn_aicmd_exec_${planned.id}`,
          form_value: { action_user_note: "DEMO-002 改成计划归还，其余继续使用" },
        },
      })) as { toast?: { type: string; content: string }; card?: { data: Record<string, unknown> } };
      expect(confirmResp.toast?.type).toBe("info");
      expect(JSON.stringify(confirmResp.card?.data)).toContain("动作执行中");

      // Wait for async Phase 2 execution to finish
      await vi.waitFor(() => {
        expect(rt.storage.getAiCommand(planned.id)?.status).toBe("completed");
      });

      expect(cliSpy).toHaveBeenCalledTimes(2);
      expect(cliSpy.mock.calls[1]?.[0].mode).toBe("execute");
      expect(cliSpy.mock.calls[1]?.[0].resumeSessionId).toBe("thr_phase1_asset_001");
      expect(cliSpy.mock.calls[1]?.[0].prompt).toContain("DEMO-002 改成计划归还，其余继续使用");
      expect(cliSpy.mock.calls[1]?.[0].prompt).toContain("tblDemo01");
      expect(cliSpy.mock.calls[1]?.[0].prompt).not.toMatch(/bytedcli|gamecli|ByteDoc|Meego/i);

      const done = rt.storage.getAiCommand(planned.id)!;
      expect(done.actionExecuted).toBe(true);
      expect(done.turnCount).toBe(2);
      expect(done.agentSessionId).toBe("thr_phase1_asset_001");
      expect(done.actionUserNote).toBe("DEMO-002 改成计划归还，其余继续使用");
      expect(done.actionExecutionResult).toContain("DEMO-002 -> 计划归还");
      expect(done.verification).toContain("rec_2=计划归还");
      expect(patchedCards.some((p) => JSON.stringify(p.card).includes("已执行验收"))).toBe(true);

      // Duplicate confirmation click after completion must be idempotent (no 3rd CLI call)
      const dupResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        context: { open_message_id: "om_action_card_1" },
        action: {
          name: `btn_aicmd_exec_${planned.id}`,
          form_value: { action_user_note: "" },
        },
      })) as { toast?: { type: string; content: string } };
      expect(dupResp.toast?.type).toBe("info");
      expect(cliSpy).toHaveBeenCalledTimes(2);
    } finally {
      await rt.stop();
    }
  });

  it("supports Bot DM bare messages, quote-reply replanning, Draft Card plan_action button, and REST replan/execute", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      rt.configManager.updateFromPatch({
        feishu: {
          domain: "feishu",
          appId: "cli_test_app",
          appSecret: "secret_test",
          receiveId: "ou_owner_1",
          receiveIdType: "open_id",
        },
        aiCommand: {
          enabled: true,
          engine: "codex_cli",
          allowExternalActionExecution: true,
          allowBareBotDm: true,
        },
      });

      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试用户甲",
        openId: "ou_owner_1",
        email: "me@example.com",
        scopes: ["offline_access"],
        missingScopes: [],
        requiredScopes: [],
        canSendViaOpenApi: false,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        refreshExpiresAt: null,
        hasRefreshToken: true,
        tokenValid: true,
        updatedAt: new Date().toISOString(),
      });

      vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_card_bare_1");
      vi.spyOn(rt.feishu, "patchCard").mockResolvedValue(undefined);
      const cliSpy = vi.spyOn(rt.aiCommands, "runLocalCliAgent").mockResolvedValue({
        sessionId: "thr_bare_dm_001",
        text: JSON.stringify({
          summary: "已拟定资产更新方案",
          analysis: "检测到 1 条本人资产",
          verification: "只读核验通过",
          needs_write_confirmation: true,
          action_plan: {
            title: "更新资产状态",
            target_summary: "base=DemoBase01",
            risk_level: "low",
            tool_hint: "lark-cli",
            changes: [{ item: "DEMO-001", before: "空", after: "继续使用" }],
            execution_steps: ["批量更新"],
            warnings: [],
          },
          suggested_chat_reply: "已更新",
        }),
      });

      // Seed an unrelated recent Copilot draft from another group chat to ensure standalone Bot DM pastes don't mis-link it
      const preIso = new Date().toISOString();
      rt.storage.insertCopilotDraft({
        feishuMessageId: "om_unrelated_gui_draft",
        chatId: "oc_unrelated_gui_group",
        chatName: "示例界面讨论群",
        chatType: "group",
        senderId: "ou_colleague",
        senderName: "示例同事戊",
        originalText: "GUI 配置界面需要调整一下间距",
        messageCreatedAt: preIso,
        urgency: "normal",
        aiSummary: "GUI 配置讨论",
        aiReason: "群消息",
        suggestedReply: "好的，我来看下",
        suggestedReaction: "",
        editedReply: "",
        cardMessageId: "om_unrelated_card",
        replyMessageId: "",
        reactionSent: "",
        status: "pending",
        digestState: "none",
        errorMessage: "",
        createdAt: preIso,
        updatedAt: preIso,
      });

      // 1) Bare message in Bot DM (without /ai prefix) from owner triggers action planning WITHOUT attaching unrelated draft
      await rt.copilot.handleWsMessageReceive({
        sender: { sender_id: { open_id: "ou_owner_1" }, sender_type: "user" },
        message: {
          message_id: "om_bare_dm_1",
          chat_id: "oc_bot_dm",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({
            text: "@所有人 帮我完成示例资产盘点 https://acme.larkoffice.com/base/DemoBase01",
          }),
        },
      });
      await rt.aiCommands.waitForIdle();
      const cmdsAfterBare = rt.storage.listAiCommands();
      expect(cmdsAfterBare).toHaveLength(1);
      expect(cmdsAfterBare[0].taskMode).toBe("action");
      expect(cmdsAfterBare[0].status).toBe("awaiting_confirm");
      expect(cmdsAfterBare[0].linkedDraftId).toBe(0);
      expect(cmdsAfterBare[0].linkedChatId).toBe("");

      // 2) Trivial ack in Bot DM and bare message in a group chat are ignored
      await rt.copilot.handleWsMessageReceive({
        sender: { sender_id: { open_id: "ou_owner_1" }, sender_type: "user" },
        message: {
          message_id: "om_bare_ack",
          chat_id: "oc_bot_dm",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "好的" }),
        },
      });
      await rt.copilot.handleWsMessageReceive({
        sender: { sender_id: { open_id: "ou_owner_1" }, sender_type: "user" },
        message: {
          message_id: "om_group_bare",
          chat_id: "oc_group_1",
          chat_type: "group",
          message_type: "text",
          content: JSON.stringify({
            text: "帮我更新多维表格 https://acme.larkoffice.com/base/DemoBase01",
          }),
        },
      });
      expect(rt.storage.listAiCommands()).toHaveLength(1);

      // 3) Quote-replying to the awaiting_confirm Action Card in Bot DM triggers replanActionCommand
      await rt.copilot.handleWsMessageReceive({
        sender: { sender_id: { open_id: "ou_owner_1" }, sender_type: "user" },
        message: {
          message_id: "om_replan_reply",
          chat_id: "oc_bot_dm",
          chat_type: "p2p",
          parent_id: "om_card_bare_1",
          message_type: "text",
          content: JSON.stringify({ text: "把 DEMO-001 改成计划归还再重新拟定" }),
        },
      });
      await rt.aiCommands.waitForIdle();
      expect(cliSpy).toHaveBeenCalledTimes(2);
      expect(rt.storage.getAiCommand(cmdsAfterBare[0].id)?.actionUserNote).toBe(
        "把 DEMO-001 改成计划归还再重新拟定",
      );

      // 4) Copilot Draft Card renders plan_action button and clicking it enqueues an action task
      const nowIso = new Date().toISOString();
      const draft = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_group_asset_notice",
        chatId: "oc_team_group",
        chatName: "研发大群",
        chatType: "group",
        senderId: "ou_admin",
        senderName: "行政同学",
        originalText:
          "@所有人 年度资产盘点开始了，请更新第五列 https://acme.larkoffice.com/base/DemoBase01",
        messageCreatedAt: nowIso,
        urgency: "normal",
        aiSummary: "年度资产盘点通知",
        aiReason: "团队公告",
        suggestedReply: "收到，马上核对更新",
        suggestedReaction: "",
        editedReply: "",
        cardMessageId: "om_draft_card_asset",
        replyMessageId: "",
        reactionSent: "",
        status: "pending",
        digestState: "none",
        errorMessage: "",
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const draftCardJson = JSON.stringify(
        FeishuClient.buildCopilotDraftCard(draft, "feishu", {
          enableActionExecution: true,
        }),
      );
      expect(draftCardJson).toContain('"action":"plan_action"');

      const oldCard = rt.storage.insertCopilotDraft({
        ...draft, feishuMessageId: "om_project", cardMessageId: "om_project_card",
        originalText: "https://project.feishu.cn/demo/story/detail/123",
      });
      const stale = await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" }, context: { open_message_id: oldCard.cardMessageId },
        action: { value: { action: "plan_action", draftId: String(oldCard.id) } },
      });
      expect(stale.toast).toMatchObject({ type: "warning", content: expect.stringContaining("不再支持") });
      expect(rt.storage.listAiCommands()).toHaveLength(1);

      const planBtnResp = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_1" },
        context: { open_message_id: "om_draft_card_asset" },
        action: { value: { action: "plan_action", draftId: String(draft.id) } },
      })) as { toast?: { type: string } };
      expect(planBtnResp.toast?.type).toBe("info");
      await rt.aiCommands.waitForIdle();

      const allCmds = rt.storage.listAiCommands();
      expect(allCmds).toHaveLength(2);
      const fromDraft = allCmds.find((c) => c.linkedDraftId === draft.id)!;
      expect(fromDraft.taskMode).toBe("action");
      expect(fromDraft.linkedChatId).toBe("oc_team_group");

      // 5) REST API /api/ai-commands/:id/replan works cleanly
      const replanRes = await app.request(`/api/ai-commands/${fromDraft.id}/replan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userNote: "只核对显示器" }),
      });
      expect(replanRes.status).toBe(200);
      await rt.aiCommands.waitForIdle();
      expect(rt.storage.getAiCommand(fromDraft.id)?.actionUserNote).toBe("只核对显示器");
    } finally {
      await rt.stop();
    }
  });

  it("migrates legacy SQLite ai_commands table seamlessly without losing existing rows", () => {
    const dir = makeTmpDir("cyberstar-migrate-");
    const dbPath = path.join(dir, "cyberstar.db");

    // Seed a legacy DB missing task_mode / action_* columns
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE ai_commands (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        feishu_message_id TEXT NOT NULL UNIQUE,
        source_channel TEXT NOT NULL DEFAULT 'polling',
        chat_id TEXT NOT NULL DEFAULT '',
        chat_name TEXT NOT NULL DEFAULT '',
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        is_bot_dm INTEGER NOT NULL DEFAULT 0,
        parent_message_id TEXT NOT NULL DEFAULT '',
        linked_draft_id INTEGER NOT NULL DEFAULT 0,
        linked_chat_id TEXT NOT NULL DEFAULT '',
        linked_chat_name TEXT NOT NULL DEFAULT '',
        linked_chat_type TEXT NOT NULL DEFAULT 'p2p',
        linked_sender_name TEXT NOT NULL DEFAULT '',
        raw_text TEXT NOT NULL,
        instruction TEXT NOT NULL,
        engine TEXT NOT NULL DEFAULT 'codex_cli',
        commit_mode TEXT NOT NULL DEFAULT 'confirm_before_commit',
        direct_commit_requested INTEGER NOT NULL DEFAULT 0,
        project_id INTEGER NOT NULL DEFAULT 0,
        project_name TEXT NOT NULL DEFAULT '',
        project_root_path TEXT NOT NULL DEFAULT '',
        vcs_type TEXT NOT NULL DEFAULT 'none',
        vcs_branch TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'completed',
        summary TEXT NOT NULL DEFAULT '',
        analysis TEXT NOT NULL DEFAULT '',
        verification TEXT NOT NULL DEFAULT '',
        commit_message TEXT NOT NULL DEFAULT '',
        suggested_chat_reply TEXT NOT NULL DEFAULT '',
        changed_files TEXT NOT NULL DEFAULT '[]',
        diff_preview TEXT NOT NULL DEFAULT '',
        commit_hash TEXT NOT NULL DEFAULT '',
        pushed INTEGER NOT NULL DEFAULT 0,
        reply_sent INTEGER NOT NULL DEFAULT 0,
        card_message_id TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO ai_commands (feishu_message_id, raw_text, instruction, created_at, updated_at)
      VALUES ('om_legacy_1', '/ai fix bug', 'fix bug', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `);
    rawDb.close();

    const storage = new Storage(dbPath);
    try {
      const items = storage.listAiCommands();
      expect(items).toHaveLength(1);
      expect(items[0].taskMode).toBe("code");
      expect(items[0].actionPlan).toBeNull();
      expect(items[0].replyFilled).toBe(false);
      expect(items[0].actionExecuted).toBe(false);
      expect(items[0].agentSessionId).toBe("");
      expect(items[0].turnCount).toBe(1);
      expect(items[0].progressLog).toBe("");
      storage.updateAiCommand(items[0].id, { replyFilled: true });
    } finally {
      storage.close();
    }
    const reopened = new Storage(dbPath);
    try {
      expect(reopened.listAiCommands()[0]).toMatchObject({ replyFilled: true, replySent: false });
    } finally {
      reopened.close();
    }
  });

  it("parses Codex JSONL streaming events and AGY JSON envelopes accurately", () => {
    expect(
      parseCodexJsonlLine('{"type":"thread.started","thread_id":"00000000-0000-7000-8000-000000000001"}'),
    ).toEqual({ threadId: "00000000-0000-7000-8000-000000000001" });

    const cmdEv = parseCodexJsonlLine(
      JSON.stringify({
        type: "item.started",
        item: {
          id: "item_1",
          type: "command_execution",
          command: 'powershell.exe -NoProfile -Command "cmd /c lark-cli base +record-list --as user"',
        },
      }),
    );
    expect(cmdEv.stepText).toContain("lark-cli base +record-list");

    const mcpEv = parseCodexJsonlLine(
      JSON.stringify({
        type: "item.started",
        item: { id: "item_2", type: "mcp_tool_call", server: "lark", tool: "bitable_list" },
      }),
    );
    expect(mcpEv.stepText).toContain("lark.bitable_list");

    const cuEv = parseCodexJsonlLine(
      JSON.stringify({
        type: "item.started",
        item: { id: "item_3", type: "computer_call", action: "screenshot" },
      }),
    );
    expect(cuEv.stepText).toContain("桌面操作");

    const msgEv = parseCodexJsonlLine(
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_4", type: "agent_message", text: '{"summary":"done"}' },
      }),
    );
    expect(msgEv.finalText).toBe('{"summary":"done"}');

    expect(parseCodexJsonlLine("not json at all")).toEqual({});

    const agyClean = parseAgyJsonOutput(
      JSON.stringify({
        conversation_id: "conv-abc-123",
        status: "SUCCESS",
        response: '{"summary":"ok"}',
      }),
    );
    expect(agyClean).toEqual({ conversationId: "conv-abc-123", response: '{"summary":"ok"}' });

    const agyWithWarning = parseAgyJsonOutput(
      'Warning: minor notice\n{"conversation_id":"conv-xyz","response":"hello world"}',
    );
    expect(agyWithWarning).toEqual({ conversationId: "conv-xyz", response: "hello world" });

    expect(parseAgyJsonOutput("plain text output")).toEqual({
      conversationId: "",
      response: "plain text output",
    });

    // Browser / computer_use / Feishu schedule requests route to action mode even when code repos exist
    expect(
      detectAiCommandTaskMode({
        instruction: "帮我打开浏览器查一下今日会议日程并截屏",
        projectNames: ["cyberstar"],
        hasLocalProjects: true,
      }),
    ).toBe("action");
  });

  it("supports autonomous single-turn execution, multi-turn resume via Bot DM quote-reply & REST followup, and native image passthrough", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      rt.configManager.updateFromPatch({
        feishu: {
          domain: "feishu",
          appId: "cli_test_app",
          appSecret: "secret_test",
          receiveId: "ou_owner_1",
          receiveIdType: "open_id",
        },
        aiCommand: {
          enabled: true,
          engine: "codex_cli",
          executionPolicy: "autonomous",
          enableFullLocalCapabilities: true,
          allowExternalActionExecution: true,
          allowBareBotDm: true,
        },
      });

      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试用户甲",
        openId: "ou_owner_1",
        email: "me@example.com",
        scopes: ["offline_access"],
        missingScopes: [],
        requiredScopes: [],
        canSendViaOpenApi: false,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        refreshExpiresAt: null,
        hasRefreshToken: true,
        tokenValid: true,
        updatedAt: new Date().toISOString(),
      });

      vi.spyOn(rt.feishuUser, "downloadMessageImage").mockResolvedValue({
        messageId: "om_auto_img_1",
        imageKey: "img_v3_test_1",
        mimeType: "image/png",
        data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        sizeBytes: 8,
      });
      vi.spyOn(rt.ai, "recognizeChatImage").mockResolvedValue({
        ok: true,
        description: "桌面浏览器报错截图",
      });
      vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_card_auto_1");
      vi.spyOn(rt.feishu, "patchCard").mockResolvedValue(undefined);

      const seenImages: string[][] = [];
      const cliSpy = vi
        .spyOn(rt.aiCommands, "runLocalCliAgent")
        .mockImplementationOnce(async (opts) => {
          seenImages.push([...(opts.imagePaths ?? [])]);
          // Ensure downloaded raw image exists on disk while CLI runs
          expect(opts.imagePaths?.length).toBe(1);
          expect(fs.existsSync(opts.imagePaths![0])).toBe(true);
          opts.onProgress?.("⚡ 执行：lark-cli calendar +agenda");
          return {
            sessionId: "thr_auto_sess_1",
            text: JSON.stringify({
              ok: true,
              summary: "已直接完成日程核查与记录更新",
              result_detail: "通过 lark-cli 与截图分析已完成操作",
              verification: "回读核验通过",
              executed_items: ["日程项 -> 已更新"],
              suggested_chat_reply: "已处理完成",
            }),
          };
        })
        .mockImplementationOnce(async (opts) => {
          expect(opts.resumeSessionId).toBe("thr_auto_sess_1");
          expect(opts.mode).toBe("autonomous");
          return {
            sessionId: "thr_auto_sess_1",
            text: JSON.stringify({
              ok: true,
              summary: "已在同一会话中追加完成第二项",
              result_detail: "复用原上下文并完成追加写入",
              verification: "回读核验通过",
              executed_items: ["追加项 -> 已更新"],
              suggested_chat_reply: "追加项也完成了",
            }),
          };
        })
        .mockImplementationOnce(async (opts) => {
          expect(opts.resumeSessionId).toBe("thr_auto_sess_1");
          return {
            sessionId: "thr_auto_sess_1",
            text: JSON.stringify({
              ok: true,
              summary: "控制台第 3 轮追问执行完成",
              result_detail: "已通过 REST followup 完成",
              verification: "核验一致",
              executed_items: [],
              suggested_chat_reply: "",
            }),
          };
        });

      // 1) Autonomous execution with attached Feishu image in post message
      await rt.copilot.handleWsMessageReceive({
        sender: { sender_id: { open_id: "ou_owner_1" }, sender_type: "user" },
        message: {
          message_id: "om_auto_img_1",
          chat_id: "oc_bot_dm",
          chat_type: "p2p",
          message_type: "post",
          content: JSON.stringify({
            content: [
              [
                { tag: "text", text: "帮我根据截图更新今天飞书日程" },
                { tag: "img", image_key: "img_v3_test_1" },
              ],
            ],
          }),
        },
      });
      await rt.aiCommands.waitForIdle();

      const cmds = rt.storage.listAiCommands();
      expect(cmds).toHaveLength(1);
      const first = cmds[0];
      expect(first.status).toBe("completed");
      expect(first.actionExecuted).toBe(true);
      expect(first.agentSessionId).toBe("thr_auto_sess_1");
      expect(first.turnCount).toBe(1);
      expect(first.progressLog).toContain("lark-cli calendar +agenda");
      expect(cliSpy.mock.calls[0]?.[0].mode).toBe("autonomous");
      expect(cliSpy.mock.calls[0]?.[0].prompt).not.toMatch(/bytedcli|gamecli|ByteDoc|Meego/i);
      // Temp image file must be cleaned up after turn finishes
      expect(fs.existsSync(seenImages[0][0])).toBe(false);

      // 2) Bot DM quote-reply on completed card resumes SAME session (turn 2)
      rt.configManager.updateFromPatch({ extensions: { bytedance: true } });
      await rt.copilot.handleWsMessageReceive({
        sender: { sender_id: { open_id: "ou_owner_1" }, sender_type: "user" },
        message: {
          message_id: "om_followup_dm_2",
          chat_id: "oc_bot_dm",
          chat_type: "p2p",
          parent_id: "om_card_auto_1",
          message_type: "text",
          content: JSON.stringify({ text: "顺便再帮我把下午 3 点会议也更新一下" }),
        },
      });
      await rt.aiCommands.waitForIdle();

      const afterTurn2 = rt.storage.getAiCommand(first.id)!;
      expect(afterTurn2.turnCount).toBe(2);
      expect(afterTurn2.summary).toContain("追加完成第二项");
      expect(cliSpy.mock.calls[1]?.[0].prompt).toContain("bytedcli");
      expect(cliSpy.mock.calls[1]?.[0].prompt).toContain("gamecli");

      // 3) REST API POST /api/ai-commands/:id/followup resumes SAME session (turn 3)
      rt.configManager.updateFromPatch({ extensions: { bytedance: false } });
      const followupRes = await app.request(`/api/ai-commands/${first.id}/followup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "再核对一下明天日程" }),
      });
      expect(followupRes.status).toBe(200);
      await rt.aiCommands.waitForIdle();

      const afterTurn3 = rt.storage.getAiCommand(first.id)!;
      expect(afterTurn3.turnCount).toBe(3);
      expect(afterTurn3.summary).toContain("第 3 轮追问执行完成");
      expect(cliSpy.mock.calls[2]?.[0].prompt).not.toMatch(/bytedcli|gamecli|ByteDoc|Meego/i);

      // Card renders multi-turn badge & quote-reply hint
      const cardJson = JSON.stringify(FeishuClient.buildAiCommandCard(afterTurn3, "feishu"));
      expect(cardJson).toContain("第 3 轮");
      expect(cardJson).toContain("引用回复");

      // Live running card renders progressLog
      const runningCardJson = JSON.stringify(
        FeishuClient.buildAiCommandCard(
          { ...afterTurn3, status: "running", progressLog: "[12:00:01] ⚡ 执行：lark-cli whoami" },
          "feishu",
        ),
      );
      expect(runningCardJson).toContain("实时执行进度");
      expect(runningCardJson).toContain("lark-cli whoami");
    } finally {
      await rt.stop();
    }
  });

  it("allows Bot DM quote-reply short approval ('确认执行') on awaiting_confirm action card", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();

    try {
      rt.configManager.updateFromPatch({
        feishu: {
          domain: "feishu",
          appId: "cli_test_app",
          appSecret: "secret_test",
          receiveId: "ou_owner_1",
          receiveIdType: "open_id",
        },
        aiCommand: {
          enabled: true,
          engine: "codex_cli",
          executionPolicy: "confirm_before_write",
          allowExternalActionExecution: true,
          allowBareBotDm: true,
        },
      });
      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试用户甲",
        openId: "ou_owner_1",
        email: "me@example.com",
        scopes: ["offline_access"],
        missingScopes: [],
        requiredScopes: [],
        canSendViaOpenApi: false,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        refreshExpiresAt: null,
        hasRefreshToken: true,
        tokenValid: true,
        updatedAt: new Date().toISOString(),
      });
      vi.spyOn(rt.feishu, "sendCard").mockResolvedValue("om_card_approve_1");
      vi.spyOn(rt.feishu, "patchCard").mockResolvedValue(undefined);

      const cliSpy = vi
        .spyOn(rt.aiCommands, "runLocalCliAgent")
        .mockResolvedValueOnce({
          sessionId: "thr_approve_1",
          text: JSON.stringify({
            summary: "拟更新 1 条记录",
            analysis: "核验完毕",
            verification: "只读通过",
            needs_write_confirmation: true,
            action_plan: {
              title: "更新状态",
              target_summary: "base=B1",
              risk_level: "low",
              tool_hint: "lark-cli",
              changes: [{ item: "rec_1", before: "空", after: "继续使用" }],
              execution_steps: ["更新 rec_1"],
              warnings: [],
            },
            suggested_chat_reply: "",
          }),
        })
        .mockResolvedValueOnce({
          sessionId: "thr_approve_1",
          text: JSON.stringify({
            ok: true,
            summary: "已写入并回读通过",
            result_detail: "rec_1 -> 继续使用",
            verification: "回读一致",
            executed_items: ["rec_1 -> 继续使用"],
            suggested_chat_reply: "",
          }),
        });

      const created = await rt.aiCommands.enqueueCommand({
        feishuMessageId: "om_cmd_approve_start",
        sourceChannel: "ws_event",
        chatId: "oc_bot_dm",
        chatName: "CyberStar 机器人",
        chatType: "p2p",
        isBotDm: true,
        rawText: "/ai 更新表格 https://acme.larkoffice.com/base/DemoBase01",
        sendCard: true,
      });
      await rt.aiCommands.waitForIdle();
      expect(rt.storage.getAiCommand(created!.id)?.status).toBe("awaiting_confirm");

      // Quote-reply with "确认执行" approves Phase 2 directly!
      await rt.copilot.handleWsMessageReceive({
        sender: { sender_id: { open_id: "ou_owner_1" }, sender_type: "user" },
        message: {
          message_id: "om_dm_approve_text",
          chat_id: "oc_bot_dm",
          chat_type: "p2p",
          parent_id: "om_card_approve_1",
          message_type: "text",
          content: JSON.stringify({ text: "确认执行" }),
        },
      });

      await vi.waitFor(() => {
        expect(rt.storage.getAiCommand(created!.id)?.status).toBe("completed");
      });
      expect(cliSpy).toHaveBeenCalledTimes(2);
      expect(cliSpy.mock.calls[1]?.[0].mode).toBe("execute");
      expect(cliSpy.mock.calls[1]?.[0].resumeSessionId).toBe("thr_approve_1");
      expect(rt.storage.getAiCommand(created!.id)?.actionExecuted).toBe(true);
    } finally {
      await rt.stop();
    }
  });

  it("never resolves packaged Electron CyberStar.exe as node.exe when unwrapping Windows .cmd shims", () => {
    const electronExe = "C:\\Users\\Admin\\AppData\\Local\\Programs\\CyberStar\\CyberStar.exe";
    const npmDir = "C:\\Users\\Admin\\AppData\\Roaming\\npm";
    const realNode = "C:\\Program Files\\nodejs\\node.exe";

    // Inside Electron with real node.exe on PATH -> returns real node.exe
    const resolvedFromPath = resolveWindowsNodeBinary(npmDir, {
      pathEnv: `C:\\Windows\\System32;C:\\Program Files\\nodejs;${npmDir}`,
      execPath: electronExe,
      isElectron: true,
      isFileSync: (p) => p.toLowerCase() === realNode.toLowerCase() || p.toLowerCase() === electronExe.toLowerCase(),
    });
    expect(resolvedFromPath?.toLowerCase()).toBe(realNode.toLowerCase());

    // Inside Electron with NO standalone node.exe anywhere -> returns null (never CyberStar.exe!)
    const resolvedMissing = resolveWindowsNodeBinary(npmDir, {
      pathEnv: "C:\\Windows\\System32",
      execPath: electronExe,
      isElectron: true,
      isFileSync: (p) => p.toLowerCase() === electronExe.toLowerCase(),
    });
    expect(resolvedMissing).toBeNull();

    // Sibling node.exe next to .cmd takes priority
    const siblingNode = path.win32.join(npmDir, "node.exe");
    const resolvedSibling = resolveWindowsNodeBinary(npmDir, {
      pathEnv: "C:\\Program Files\\nodejs",
      execPath: electronExe,
      isElectron: true,
      isFileSync: (p) =>
        p.toLowerCase() === siblingNode.toLowerCase() || p.toLowerCase() === realNode.toLowerCase(),
    });
    expect(resolvedSibling?.toLowerCase()).toBe(siblingNode.toLowerCase());

    const standalone = "D:\\Standalone\\node.exe";
    expect(resolveWindowsNodeBinary("", {
      pathEnv: "",
      execPath: standalone,
      isElectron: false,
      isFileSync: candidate => candidate === standalone,
    })).toBe(standalone);
  });
});
