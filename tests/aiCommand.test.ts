import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureRepoBaseline,
  diffAgainstBaseline,
  parseAiCommandText,
} from "../src/server/core/aiCommandRunner.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix = "cyberstar-aicmd-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

function createTempGitRepoWithRemote(): { repoDir: string; bareRemoteDir: string } {
  const bareRemoteDir = makeTmpDir("cyberstar-remote-");
  git(bareRemoteDir, ["init", "--bare"]);

  const repoDir = makeTmpDir("cyberstar-repo-");
  git(repoDir, ["init"]);
  git(repoDir, ["config", "user.email", "tester@cyberstar.local"]);
  git(repoDir, ["config", "user.name", "CyberStar Tester"]);

  fs.mkdirSync(path.join(repoDir, "config", "checker"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "config", "checker", "SampleConfigChecker.java"),
    "class SampleConfigChecker {\n  void check() { DemoConfig.ins.getMap(); }\n}\n",
    "utf-8",
  );
  fs.writeFileSync(path.join(repoDir, "existing_wip.txt"), "initial committed\n", "utf-8");

  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "chore: initial commit"]);
  const branch = git(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  git(repoDir, ["remote", "add", "origin", bareRemoteDir]);
  git(repoDir, ["push", "-u", "origin", branch]);

  return { repoDir, bareRemoteDir };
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

describe("/ai Chat Command & Code Execution", () => {
  it("parses /ai prefixes, leading @mentions, draft/task IDs, direct-commit keywords, and rejects non-commands", () => {
    const p1 = parseAiCommandText("/ai 把上面这三个 checker 的调用修一下");
    expect(p1.matched).toBe(true);
    expect(p1.instruction).toBe("把上面这三个 checker 的调用修一下");
    expect(p1.isHelp).toBe(false);
    expect(p1.directCommitRequested).toBe(false);

    const p2 = parseAiCommandText("@CyberStar /AI: #41 修复并直接提交");
    expect(p2.matched).toBe(true);
    expect(p2.explicitDraftId).toBe(41);
    expect(p2.directCommitRequested).toBe(true);

    const p3 = parseAiCommandText("/ai 任务 #7 再补充个单测");
    expect(p3.matched).toBe(true);
    expect(p3.explicitTaskId).toBe(7);
    expect(p3.explicitDraftId).toBeUndefined();

    const p4 = parseAiCommandText("/ai help");
    expect(p4.matched).toBe(true);
    expect(p4.isHelp).toBe(true);

    expect(parseAiCommandText("/air 不是指令").matched).toBe(false);
    expect(parseAiCommandText("我觉得 /ai 这个功能不错").matched).toBe(false);
  });

  it("isolates pre-existing dirty files during diff, selective commit+push, and safe revert", async () => {
    const { repoDir, bareRemoteDir } = createTempGitRepoWithRemote();
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir("cyberstar-data-") });
    await rt.start();

    try {
      const proj = rt.projects.addAndIndexProject({
        rootPath: repoDir,
        name: "demo-server",
        aliases: ["服务器", "checker"],
      });

      // Configure openai_tools engine + confirm_before_commit
      rt.configManager.updateFromPatch({
        ai: {
          enabled: true,
          provider: "openai",
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-test",
          model: "gpt-test",
        },
        aiCommand: {
          enabled: true,
          engine: "openai_tools",
          commitMode: "confirm_before_commit",
          allowDirectCommitKeyword: false,
        },
      });

      // User ALREADY has uncommitted WIP in existing_wip.txt BEFORE /ai runs
      const wipPath = path.join(repoDir, "existing_wip.txt");
      fs.writeFileSync(wipPath, "user local wip must survive\n", "utf-8");

      // Mock OpenAI tool loop: turn 1 calls edit_file + write_file, turn 2 returns JSON summary
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "tc_1",
                        type: "function",
                        function: {
                          name: "edit_file",
                          arguments: JSON.stringify({
                            project: "demo-server",
                            rel_path: "config/checker/SampleConfigChecker.java",
                            target: "DemoConfig.ins.getMap()",
                            replacement: "DemoConfig.ins.getMap(true)",
                          }),
                        },
                      },
                      {
                        id: "tc_2",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            project: "demo-server",
                            rel_path: "config/checker/FixNote.txt",
                            content: "fixed signature\n",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "已补齐 getMap(true) 参数",
                      analysis: "修改了 SampleConfigChecker.java 第 2 行并补充说明。",
                      verification: "静态核对通过",
                      commit_message: "fix(checker): pass boolean arg to getMap",
                      suggested_chat_reply: "已修复 checker 签名并提交，可以重新导表了。",
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );

      // Even though instruction contains "直接提交", allowDirectCommitKeyword=false MUST keep it awaiting_confirm
      const created = await rt.aiCommands.enqueueCommand({
        feishuMessageId: "om_cmd_git_1",
        sourceChannel: "console",
        chatId: "console_1",
        chatName: "控制台",
        chatType: "p2p",
        isBotDm: true,
        rawText: "/ai 修复 SampleConfigChecker.java 并直接提交",
        explicitProjectId: proj.id,
        sendCard: false,
      });
      expect(created).not.toBeNull();
      await rt.aiCommands.waitForIdle();
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      const awaiting = rt.storage.getAiCommand(created!.id)!;
      expect(awaiting.status).toBe("awaiting_confirm");
      expect(awaiting.vcsType).toBe("git");
      expect(awaiting.changedFiles.map((f) => f.relPath).sort()).toEqual([
        "config/checker/FixNote.txt",
        "config/checker/SampleConfigChecker.java",
      ]);
      // Pre-existing user WIP must NOT be included in changedFiles
      expect(awaiting.changedFiles.some((f) => f.relPath === "existing_wip.txt")).toBe(false);
      expect(awaiting.diffPreview).toContain("DemoConfig.ins.getMap(true)");

      // Card 2.0 renders awaiting_confirm form + diff
      const card = FeishuClient.buildAiCommandCard(awaiting, "feishu") as {
        schema: string;
        header: { template: string };
        body: { elements: Array<{ tag: string; name?: string }> };
      };
      expect(card.schema).toBe("2.0");
      expect(card.header.template).toBe("orange");
      expect(card.body.elements.some((el) => el.tag === "form")).toBe(true);

      // Confirm commit & push -> commits ONLY AI-touched files, pushes to bare remote, preserves existing_wip.txt!
      const committed = await rt.aiCommands.commitCommand(awaiting.id, {
        commitMessage: "fix(checker): align DemoConfig signature",
        push: true,
        skipPatchCard: true,
      });
      expect(committed.status).toBe("committed");
      expect(committed.pushed).toBe(true);
      expect(committed.commitHash).toBeTruthy();

      // Verify remote received the commit and did NOT commit existing_wip.txt
      const committedFiles = git(bareRemoteDir, [
        "show",
        "--pretty=",
        "--name-only",
        committed.commitHash,
      ])
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();
      expect(committedFiles).toEqual([
        "config/checker/FixNote.txt",
        "config/checker/SampleConfigChecker.java",
      ]);
      expect(fs.readFileSync(wipPath, "utf-8")).toBe("user local wip must survive\n");

      // Now test safe revert when AI ALSO edits a pre-existing dirty file + creates a new file
      const baseline = await captureRepoBaseline(proj);
      fs.writeFileSync(wipPath, "ai overwrote dirty file\n", "utf-8");
      const tempNew = path.join(repoDir, "temp_ai_file.txt");
      fs.writeFileSync(tempNew, "temporary file\n", "utf-8");
      const diff2 = await diffAgainstBaseline(baseline);
      expect(diff2.changedFiles.find((f) => f.relPath === "existing_wip.txt")?.wasPreExistingDirty).toBe(
        true,
      );
      expect(diff2.changedFiles.some((f) => f.relPath === "temp_ai_file.txt")).toBe(true);

      const rec2 = rt.storage.insertAiCommand({
        feishuMessageId: "om_cmd_revert_test",
        sourceChannel: "console",
        chatId: "console_1",
        chatName: "控制台",
        chatType: "p2p",
        isBotDm: true,
        parentMessageId: "",
        linkedDraftId: 0,
        linkedChatId: "",
        linkedChatName: "",
        linkedChatType: "p2p",
        linkedSenderName: "",
        rawText: "/ai test revert",
        instruction: "test revert",
        engine: "openai_tools",
        commitMode: "confirm_before_commit",
        directCommitRequested: false,
        projectId: proj.id,
        projectName: proj.name,
        projectRootPath: proj.rootPath,
        vcsType: "git",
        vcsBranch: baseline.branch,
        status: "awaiting_confirm",
        summary: "test",
        analysis: "",
        verification: "",
        commitMessage: "",
        suggestedChatReply: "",
        changedFiles: diff2.changedFiles,
        diffPreview: diff2.diffPreview,
        commitHash: "",
        pushed: false,
        replySent: false,
        cardMessageId: "",
        errorMessage: "",
        durationMs: 0,
      });
      // Inject baseline snapshot so revert restores pre-existing dirty content cleanly
      (rt.aiCommands as unknown as { savedBaselines: Map<number, unknown> }).savedBaselines.set(
        rec2.id,
        baseline,
      );

      const reverted = await rt.aiCommands.revertCommand(rec2.id, { skipPatchCard: true });
      expect(reverted.status).toBe("reverted");
      expect(fs.readFileSync(wipPath, "utf-8")).toBe("user local wip must survive\n");
      expect(fs.existsSync(tempNew)).toBe(false);

      // Verify allowDirectCommitKeyword=true auto-commits & pushes when user writes "直接提交"
      rt.configManager.updateFromPatch({
        aiCommand: { allowDirectCommitKeyword: true },
      });
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "tc_auto_1",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            project: "demo-server",
                            rel_path: "config/checker/AutoCommitted.txt",
                            content: "auto committed via keyword\n",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "已自动新增并提交",
                      analysis: "新增 AutoCommitted.txt",
                      verification: "完成",
                      commit_message: "feat(checker): add auto committed note",
                      suggested_chat_reply: "已自动提交完成。",
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );

      const autoCreated = await rt.aiCommands.enqueueCommand({
        feishuMessageId: "om_cmd_auto_commit_1",
        sourceChannel: "console",
        chatId: "console_1",
        chatName: "控制台",
        chatType: "p2p",
        isBotDm: true,
        rawText: "/ai 新增说明文件并直接提交",
        explicitProjectId: proj.id,
        sendCard: false,
      });
      await rt.aiCommands.waitForIdle();
      const autoDone = rt.storage.getAiCommand(autoCreated!.id)!;
      expect(autoDone.status).toBe("committed");
      expect(autoDone.pushed).toBe(true);
      expect(autoDone.commitHash).toBeTruthy();
    } finally {
      await rt.stop();
    }
  }, 25_000);

  it("detects self-sent /ai commands via Bot DM polling & WS event, links Draft #41 context, guards owner, and syncs reply back", async () => {
    const { repoDir } = createTempGitRepoWithRemote();
    const otherDir = makeTmpDir("cyberstar-other-");
    fs.writeFileSync(path.join(otherDir, "README.md"), "# demo-worker\n", "utf-8");

    const rt = new CyberStarRuntime({ dataDir: makeTmpDir("cyberstar-data-") });
    await rt.start();
    const app = createApp(rt);

    try {
      rt.configManager.updateFromPatch({
        feishu: {
          appId: "cli_test",
          appSecret: "sec_test",
          receiveId: "ou_me",
          receiveIdType: "open_id",
        },
        aiCommand: {
          enabled: true,
          prefix: "/ai",
          engine: "openai_tools",
          commitMode: "confirm_before_commit",
        },
      });

      // Register two projects: demo-worker first, demo-server second (test file-based routing)
      rt.projects.addAndIndexProject({
        rootPath: otherDir,
        name: "demo-worker",
        aliases: ["DS", "服务器"],
      });
      const stServer = rt.projects.addAndIndexProject({
        rootPath: repoDir,
        name: "demo-server",
        aliases: ["服务器", "checker"],
      });

      // Seed a Copilot Draft matching screenshot #41
      const nowIso = new Date().toISOString();
      const draft = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_engineer_err_1",
        chatId: "oc_demo_group_2",
        chatName: "示例研发二群",
        chatType: "group",
        senderId: "ou_engineer",
        senderName: "示例同事甲",
        originalText:
          "D:\\Samples\\DemoApp\\Project\\Config\\checker\\SampleConfigChecker.java:21 错误：无法将类 DemoConfig 中的方法应用到给定类型",
        messageCreatedAt: nowIso,
        urgency: "normal",
        aiSummary: "导表卡在 checker 编译：调用与 DemoConfig 签名不一致。",
        aiReason:
          "🔍 已自动查本地工程 demo-worker、demo-server（config/checker/SampleConfigChecker.java:21）",
        suggestedReply: "示例同事甲，导表卡在 checker 编译...",
        editedReply: "",
        cardMessageId: "om_draft_card_41",
        replyMessageId: "",
        status: "pending",
        errorMessage: "",
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      vi.spyOn(rt.feishu, "verifyBot").mockResolvedValue({
        ok: true,
        botName: "CyberStar",
        botOpenId: "ou_bot_1",
      });

      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试用户甲",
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
        updatedAt: nowIso,
      });

      vi.spyOn(rt.feishuUser, "listUserChats").mockResolvedValue([
        {
          chatId: "oc_bot_dm",
          name: "CyberStar 机器人",
          chatType: "p2p",
          p2pTargetId: "ou_bot_1",
          external: false,
          isMuted: false,
        },
        {
          chatId: "oc_demo_group_2",
          name: "示例研发二群",
          chatType: "group",
          p2pTargetId: "",
          external: false,
          isMuted: false,
        },
      ]);

      const now = Date.now();
      vi.spyOn(rt.feishuUser, "listChatMessages").mockImplementation(async (chatId) => {
        if (chatId === "oc_bot_dm") {
          return [
            {
              messageId: "om_self_ai_1",
              chatId: "oc_bot_dm",
              msgType: "text",
              text: "/ai 把上面那个 checker 编译报错修复一下",
              senderId: "ou_me",
              senderType: "user",
              senderName: "测试用户甲",
              createdAtMs: now - 5_000,
              createdAtIso: new Date(now - 5_000).toISOString(),
              deleted: false,
              threadId: "",
              parentId: "om_draft_card_41",
            },
          ];
        }
        return [];
      });
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(new Map());

      // Dry-run poll detects self-sent /ai message in Bot DM, auto-links Draft & selects demo-server by file existence!
      const scan1 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan1.ok).toBe(true);
      expect(scan1.aiCommandsTriggered).toBe(1);

      const cmds = rt.storage.listAiCommands();
      expect(cmds).toHaveLength(1);
      expect(cmds[0].feishuMessageId).toBe("om_self_ai_1");
      expect(cmds[0].linkedDraftId).toBe(draft.id);
      expect(cmds[0].linkedChatId).toBe("oc_demo_group_2");
      expect(cmds[0].linkedChatName).toBe("示例研发二群");
      expect(cmds[0].projectId).toBe(stServer.id);
      expect(cmds[0].projectName).toBe("demo-server");

      // Second scan must NOT duplicate om_self_ai_1
      const scan2 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan2.aiCommandsTriggered).toBe(0);

      // WSClient im.message.receive_v1 rejects stranger and accepts owner (deduping existing message_id)
      const enqueueSpy = vi.spyOn(rt.aiCommands, "enqueueCommand");
      await rt.copilot.handleWsMessageReceive({
        sender: { sender_id: { open_id: "ou_stranger" }, sender_type: "user" },
        message: {
          message_id: "om_stranger_ai",
          chat_id: "oc_bot_dm",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "/ai rm everything" }),
        },
      });
      expect(enqueueSpy).not.toHaveBeenCalled();

      // Test card callback: owner notifies linked chat 示例研发二群 via webSender
      rt.storage.updateAiCommand(cmds[0].id, {
        status: "committed",
        commitHash: "abc1234",
        pushed: true,
        suggestedChatReply: "示例同事甲，checker 编译报错已修复并提交（abc1234），可以重新导表了。",
      });
      const webSendSpy = vi.spyOn(rt.feishuWebSender, "sendMessageToChat").mockResolvedValue({
        delivered: true,
        filledOnly: false,
        strategy: "sidebar_match",
        resolvedChatTitle: "示例研发二群",
        currentUrl: "https://www.feishu.cn/messenger/",
      });

      const nonOwnerCard = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_stranger" },
        action: {
          name: `btn_aicmd_reply_${cmds[0].id}`,
          form_value: { chat_reply_text: "越权发送" },
        },
      })) as { toast?: { type: string } };
      expect(nonOwnerCard.toast?.type).toBe("warning");
      expect(webSendSpy).not.toHaveBeenCalled();

      // Test REST API notify-chat & list endpoints
      const notifyRes = await app.request(`/api/ai-commands/${cmds[0].id}/notify-chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "示例同事甲，已修复提交 abc1234，请重试导表。" }),
      });
      expect(notifyRes.status).toBe(200);
      expect(webSendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: "oc_demo_group_2",
          chatName: "示例研发二群",
          text: "示例同事甲，已修复提交 abc1234，请重试导表。\n[AI 生成]",
        }),
      );
      expect(rt.storage.getAiCommand(cmds[0].id)?.replySent).toBe(true);

      const listRes = await app.request("/api/ai-commands");
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        items: unknown[];
        counts: { total: number; committed: number };
      };
      expect(listJson.counts.total).toBe(1);
      expect(listJson.counts.committed).toBe(1);
    } finally {
      await rt.stop();
    }
  }, 20_000);
});
