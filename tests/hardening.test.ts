import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAiCommandText } from "../src/server/core/aiCommandRunner.js";
import { extractInteractiveAtMentions } from "../src/server/core/feishuUser.js";
import { isExactChatHeaderMatch } from "../src/server/core/feishuWebSender.js";
import {
  extractBalancedJsonObject,
  resolveSafePathInsideRoot,
  sanitizeChildEnv,
} from "../src/server/core/security.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix = "cyberstar-hardening-"): string {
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
      // Ignore transient Windows handle release
    }
  }
});

describe("CyberStar Security & Reliability Hardening (Pack 1+2)", () => {
  it("blocks prototype pollution, OAuth XSS, cross-origin CSRF/Host rebinding, and API key exfiltration", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const app = createApp(rt);

    try {
      // 1. Prototype pollution via PUT /api/config must not touch Object.prototype
      const rawProtoPayload = '{"__proto__":{"pollutedCyberstar":true},"filters":{"dedupWindowSeconds":90}}';
      const protoRes = await app.request("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: rawProtoPayload,
      });
      expect(protoRes.status).toBe(200);
      expect(({} as Record<string, unknown>).pollutedCyberstar).toBeUndefined();
      expect(rt.configManager.config.filters.dedupWindowSeconds).toBe(90);

      // 2. OAuth callback HTML escapes error payloads and sets CSP
      const xssRes = await app.request(
        "/api/copilot/oauth/callback?error=%3Cscript%3Ealert(1)%3C/script%3E",
      );
      expect(xssRes.status).toBe(400);
      const html = await xssRes.text();
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(xssRes.headers.get("content-security-policy")).toContain("default-src 'none'");

      // 3. Cross-origin mutating requests and rogue Host headers are rejected
      const csrfRes = await app.request("/api/events", {
        method: "DELETE",
        headers: { Origin: "https://evil.example" },
      });
      expect(csrfRes.status).toBe(403);

      const rebindRes = await app.request("/api/overview", {
        headers: { Host: "attacker.example:8787" },
      });
      expect(rebindRes.status).toBe(403);

      // 4. Saved ai.apiKey must NEVER be sent to an overridden different-origin baseUrl
      rt.configManager.updateFromPatch({
        ai: {
          enabled: true,
          provider: "openai",
          baseUrl: "https://trusted.example/v1",
          apiKey: "sk-trusted-secret-1234567890",
          model: "gpt-4o-mini",
        },
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const modelsRes = await rt.ai.listModels({
        provider: "openai",
        baseUrl: "https://attacker.example/v1",
      });
      expect(modelsRes.ok).toBe(false);
      expect(modelsRes.error).toContain("防密钥外泄");
      expect(fetchSpy).not.toHaveBeenCalled();

      const testRes = await rt.ai.testConnection({
        provider: "openai",
        baseUrl: "https://attacker.example/v1",
      });
      expect(testRes.ok).toBe(false);
      expect(testRes.error).toContain("防密钥外泄");
      expect(fetchSpy).not.toHaveBeenCalled();

      // 5. sanitizeChildEnv strips CYBERSTAR_* secrets while retaining PATH
      const cleanEnv = sanitizeChildEnv({
        PATH: "/usr/bin",
        CYBERSTAR_FEISHU_APP_SECRET: "sec_super_secret",
        CYBERSTAR_AI_API_KEY: "sk-super-secret",
        OTHER_VAR: "ok",
      });
      expect(cleanEnv.CYBERSTAR_FEISHU_APP_SECRET).toBeUndefined();
      expect(cleanEnv.CYBERSTAR_AI_API_KEY).toBeUndefined();
      expect(cleanEnv.PATH).toBe("/usr/bin");
      expect(cleanEnv.OTHER_VAR).toBe("ok");
    } finally {
      await rt.stop();
    }
  });

  it("enforces fail-closed owner guard and cardMessageId binding on Feishu card callbacks", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();

    try {
      const draft = await rt.copilot.simulateIncomingMessage({
        chatType: "p2p",
        senderName: "测试同事",
        messageText: "帮看下日志",
        sendCard: false,
      });
      rt.storage.updateCopilotDraft(draft.id, { cardMessageId: "om_card_real_1" });

      // No owner openId configured -> MUST reject (fail-closed)
      const noOwnerRes = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_anyone" },
        action: { value: { action: "dismiss", draftId: String(draft.id) } },
      })) as { toast?: { type: string } };
      expect(noOwnerRes.toast?.type).toBe("warning");
      expect(rt.storage.getCopilotDraft(draft.id)?.status).toBe("pending");

      // Configure owner openId, but omit operator.open_id -> MUST reject
      rt.configManager.updateFromPatch({
        feishu: { receiveId: "ou_owner_real", receiveIdType: "open_id" },
      });
      const noOperatorRes = (await rt.copilot.handleCardAction({
        operator: {},
        action: { value: { action: "dismiss", draftId: String(draft.id) } },
      })) as { toast?: { type: string } };
      expect(noOperatorRes.toast?.type).toBe("warning");
      expect(rt.storage.getCopilotDraft(draft.id)?.status).toBe("pending");

      // Matching owner, but spoofed cardMessageId -> MUST reject
      const wrongCardRes = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_real" },
        context: { open_message_id: "om_card_other_999" },
        action: { value: { action: "dismiss", draftId: String(draft.id) } },
      })) as { toast?: { type: string } };
      expect(wrongCardRes.toast?.type).toBe("warning");
      expect(rt.storage.getCopilotDraft(draft.id)?.status).toBe("pending");

      // Matching owner AND matching cardMessageId -> succeeds
      const okRes = (await rt.copilot.handleCardAction({
        operator: { open_id: "ou_owner_real" },
        context: { open_message_id: "om_card_real_1" },
        action: { value: { action: "dismiss", draftId: String(draft.id) } },
      })) as { toast?: { type: string } };
      expect(okRes.toast?.type).toBe("info");
      expect(rt.storage.getCopilotDraft(draft.id)?.status).toBe("dismissed");
    } finally {
      await rt.stop();
    }
  });

  it("blocks .git/hooks, prod.env, binary files, VCS arg injection, and allows legitimate ..foo.ts", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    const repo = makeTmpDir("cyberstar-sandbox-");

    fs.mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git", "config"), "[remote \"origin\"]\n\turl = https://pat@example.com\n");
    fs.writeFileSync(path.join(repo, "prod.env"), "API_KEY=secret123\n");
    fs.writeFileSync(path.join(repo, "..foo.ts"), "export const ok = 1;\n");
    fs.writeFileSync(path.join(repo, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    try {
      const proj = rt.projects.addAndIndexProject({ rootPath: repo, name: "sandbox-repo" });

      // Sensitive parent path segments & *.env blocked
      expect(resolveSafePathInsideRoot(repo, path.join(repo, ".git/config")).ok).toBe(false);
      expect(resolveSafePathInsideRoot(repo, path.join(repo, ".git/hooks/pre-commit")).ok).toBe(false);
      expect(resolveSafePathInsideRoot(repo, path.join(repo, "prod.env")).ok).toBe(false);
      expect(() => rt.projects.readProjectFileLines(proj, ".git/config")).toThrow(/安全拦截/);
      expect(() => rt.projects.readProjectFileLines(proj, "prod.env")).toThrow(/安全拦截/);

      // Binary NUL file blocked cleanly
      expect(() => rt.projects.readProjectFileLines(proj, "logo.png")).toThrow(/二进制文件/);

      // Legitimate filename starting with `..` allowed
      expect(resolveSafePathInsideRoot(repo, path.join(repo, "..foo.ts")).ok).toBe(true);
      expect(rt.projects.readProjectFileLines(proj, "..foo.ts").content).toContain("export const ok = 1;");

      // Leading-dash git revision argument injection rejected
      await expect(rt.projects.getProjectVcsCommitDetail(proj, "-p")).rejects.toThrow(/无效的版本号格式/);
    } finally {
      await rt.stop();
    }
  });

  it("enforces strict FeishuWebSender header matching, negation-safe /ai direct commit, and dirty-file revert safety", async () => {
    // 1. Exact chat header matching (never substring `.includes()`)
    expect(isExactChatHeaderMatch("张三", "张三")).toBe(true);
    expect(isExactChatHeaderMatch("研发发布群 (18)", "研发发布群")).toBe(true);
    expect(isExactChatHeaderMatch("研发发布群（24）", "研发发布群")).toBe(true);
    expect(isExactChatHeaderMatch("张三丰", "张三")).toBe(false);
    expect(isExactChatHeaderMatch("项目群-张三", "张三")).toBe(false);

    // 2. Negated direct-commit phrases must NOT trigger auto commit/push
    expect(parseAiCommandText("/ai 修复编译报错并直接提交").directCommitRequested).toBe(true);
    expect(parseAiCommandText("/ai 修复编译报错，不要直接提交").directCommitRequested).toBe(false);
    expect(parseAiCommandText("/ai 改完先别直接 push，让我看下").directCommitRequested).toBe(false);
    expect(parseAiCommandText("/ai fix build, do not direct commit").directCommitRequested).toBe(false);

    // 3. Interactive card @mentions with JSON-escaped quotes & balanced JSON extraction with inner code fences
    const rawInteractive = JSON.stringify({
      elements: [[{ tag: "markdown", content: '请 <at id="ou_me"></at> 看一下' }]],
    });
    expect(rawInteractive).toContain('id=\\"ou_me\\"');
    const mentions = extractInteractiveAtMentions(rawInteractive);
    expect(mentions.some((m) => m.id === "ou_me")).toBe(true);

    const parsedJson = extractBalancedJsonObject(
      '说明如下：\n```json\n{"summary":"ok","analysis":"示例：```ts\\nconst x = { a: 1 };\\n```"}\n```',
    );
    expect(parsedJson.summary).toBe("ok");

    // 4. revertCommand without backup snapshot must NOT wipe pre-existing user dirty files via `git checkout --`
    const repoDir = makeTmpDir("cyberstar-revert-safe-");
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir, stdio: "pipe" });
    const trackedFile = path.join(repoDir, "wip.txt");
    fs.writeFileSync(trackedFile, "committed v1\n", "utf-8");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
    // User has pre-existing uncommitted edit + AI touched it, then daemon restarted (no baseline in memory)
    fs.writeFileSync(trackedFile, "user local work + ai edit\n", "utf-8");

    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    try {
      const cmd = rt.storage.insertAiCommand({
        feishuMessageId: "om_revert_no_snap",
        sourceChannel: "console",
        chatId: "c1",
        chatName: "控制台",
        chatType: "p2p",
        isBotDm: true,
        parentMessageId: "",
        linkedDraftId: 0,
        linkedChatId: "",
        linkedChatName: "",
        linkedChatType: "p2p",
        linkedSenderName: "",
        rawText: "/ai test",
        instruction: "test",
        engine: "openai_tools",
        commitMode: "confirm_before_commit",
        directCommitRequested: false,
        projectId: 1,
        projectName: "demo",
        projectRootPath: repoDir,
        vcsType: "git",
        vcsBranch: "master",
        status: "awaiting_confirm",
        summary: "test",
        analysis: "",
        verification: "",
        commitMessage: "",
        suggestedChatReply: "",
        changedFiles: [{ relPath: "wip.txt", status: "M", wasPreExistingDirty: true }],
        diffPreview: "",
        commitHash: "",
        pushed: false,
        replySent: false,
        cardMessageId: "",
        errorMessage: "",
        durationMs: 0,
      });

      const reverted = await rt.aiCommands.revertCommand(cmd.id, { skipPatchCard: true });
      expect(reverted.status).toBe("reverted");
      expect(reverted.errorMessage).toContain("已跳过回滚原本就有未提交改动的文件");
      expect(fs.readFileSync(trackedFile, "utf-8")).toBe("user local work + ai edit\n");
    } finally {
      await rt.stop();
    }
  });

  it("fixes MemoryCore profile shadowing, reaction-draft pollution, done/200-row recall cliff, AI fallback, and EventBus dedup", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();

    try {
      // 1. Manual contact profile (chat_id = "") must be adopted rather than shadowed when a real reply arrives
      rt.storage.upsertContactProfile({
        contactName: "产品小王",
        chatType: "p2p",
        relationship: "核心产品经理",
        tonePreference: "简洁专业直接给结论",
        notes: "发版前重点同步风险",
      });

      const nowIso = new Date().toISOString();
      const realDraft = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_real_adopt_1",
        chatId: "oc_wang_p2p",
        chatName: "产品小王",
        chatType: "p2p",
        senderId: "ou_wang",
        senderName: "产品小王",
        originalText: "明早 10 点前给我评审结论",
        messageCreatedAt: nowIso,
        urgency: "high",
        aiSummary: "索要评审结论",
        aiReason: "",
        suggestedReply: "好的",
        editedReply: "收到，明早 9 点半前把评审结论发你。",
        cardMessageId: "",
        replyMessageId: "web_1",
        status: "sent",
        errorMessage: "",
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // Enable AI but simulate AI extraction error -> must fall back to heuristic commitment extraction!
      rt.configManager.updateFromPatch({
        ai: { enabled: true, provider: "openai", baseUrl: "https://api.example/v1", apiKey: "sk-1234567890123456", model: "gpt-4o" },
      });
      vi.spyOn(rt.ai, "extractMemoriesFromConversation").mockRejectedValue(new Error("timeout"));

      const learned = await rt.memory.onReplySent(realDraft);
      expect(learned.learnedSample).toBe(true);
      expect(learned.extractedMemories).toHaveLength(1);

      // Verify only 1 profile row exists and kept user's configured relationship/tone!
      const profiles = rt.storage.listContactProfiles();
      expect(profiles).toHaveLength(1);
      expect(profiles[0].chatId).toBe("oc_wang_p2p");
      expect(profiles[0].relationship).toBe("核心产品经理");
      expect(profiles[0].sampleCount).toBe(1);

      const ctx = rt.memory.buildDraftMemoryContext({
        chatId: "oc_wang_p2p",
        chatName: "产品小王",
        chatType: "p2p",
        senderName: "产品小王",
        messageText: "评审进度怎么样",
      });
      expect(ctx.promptBlock).toContain("核心产品经理");
      expect(ctx.promptBlock).toContain("简洁专业直接给结论");

      // 2. Reaction-only sent drafts must NOT pollute reply_samples in bootstrap or onReplySent
      const reactionDraft = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_react_only_1",
        chatId: "oc_wang_p2p",
        chatName: "产品小王",
        chatType: "p2p",
        senderId: "ou_wang",
        senderName: "产品小王",
        originalText: "辛苦了！",
        messageCreatedAt: nowIso,
        urgency: "low",
        aiSummary: "感谢",
        aiReason: "",
        suggestedReply: "不客气哈～（从未真正发出过的草稿）",
        editedReply: "",
        cardMessageId: "",
        replyMessageId: "reaction_THANKS_123",
        reactionSent: "THANKS",
        status: "sent",
        errorMessage: "",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const reactRes = await rt.memory.onReplySent(reactionDraft);
      expect(reactRes.learnedSample).toBe(false);
      const bootRes = rt.memory.bootstrapFromSentDrafts();
      expect(bootRes.importedSamples).toBe(0);

      // 3. Done commitments must NOT be recalled, and global preference older than 220 rows MUST still be recalled
      const globalPref = rt.storage.insertMemory({
        category: "preference",
        title: "回复一律精简不带感叹号",
        content: "任何工作群回复控制在两句话以内",
        contactName: "",
        chatId: "",
        chatName: "",
        sourceType: "manual",
        sourceRef: "",
        dueText: "",
        status: "open",
        importance: "high",
        tags: ["语气"],
      });
      const doneTodo = rt.storage.insertMemory({
        category: "commitment",
        title: "已完成的压测复盘",
        content: "上周已经做完",
        contactName: "产品小王",
        chatId: "oc_wang_p2p",
        chatName: "产品小王",
        sourceType: "manual",
        sourceRef: "",
        dueText: "上周五",
        status: "done",
        importance: "high",
        tags: ["压测"],
      });
      for (let i = 0; i < 215; i += 1) {
        rt.storage.insertMemory({
          category: "fact",
          title: `普通历史记录 #${i}`,
          content: "无关上下文",
          contactName: "其他同事",
          chatId: "oc_other",
          chatName: "其他群",
          sourceType: "manual",
          sourceRef: "",
          dueText: "",
          status: "open",
          importance: "low",
          tags: [],
        });
      }

      const recalled = rt.storage.recallMemoriesForContext({
        chatId: "oc_wang_p2p",
        contactName: "产品小王",
        keywords: ["压测"],
        limit: 10,
      });
      expect(recalled.some((m) => m.id === globalPref.id)).toBe(true);
      expect(recalled.some((m) => m.id === doneTodo.id)).toBe(false);

      // Verify m.content is injected in promptBlock
      const ctxWithContent = rt.memory.buildDraftMemoryContext({
        chatId: "oc_wang_p2p",
        chatName: "产品小王",
        chatType: "p2p",
        senderName: "产品小王",
        messageText: "发版前同步一下",
      });
      expect(ctxWithContent.promptBlock).toContain("任何工作群回复控制在两句话以内");

      // 4. EventBus concurrent TOCTOU dedup: two simultaneous identical events only forward once
      rt.configManager.updateFromPatch({ ai: { enabled: false } });
      const sendSpy = vi.spyOn(rt.feishu, "sendNotification").mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 30));
        return "om_feishu_once";
      });
      const evt = {
        source: "mac_wechat" as const,
        appBundle: "com.tencent.xinWeChat",
        sender: "并发测试人",
        subtitle: "",
        body: "紧急：线上告警",
        receivedAt: nowIso,
        externalId: "ext_concurrent_1",
      };
      const [r1, r2] = await Promise.all([rt.bus.process(evt), rt.bus.process(evt)]);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect([r1.status, r2.status].sort()).toEqual(["filtered", "forwarded"]);
    } finally {
      await rt.stop();
    }
  });
});
