import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { resolveLogPath, rotateLogFile } from "../src/server/core/serviceManager.js";
import {
  extractIndexTokens,
  nextLexPrefix,
  parseSearchQuery,
} from "../src/server/core/textSearch.js";
import { CyberStarRuntime } from "../src/server/runtime.js";
import { Storage } from "../src/server/storage.js";
import { createApp } from "../src/server/web/app.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix = "cyberstar-pack4-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Pack 4: Daemon Maintenance, Inverted-Index Search & Async Indexing", () => {
  it("rotates cyberstar.log with backup cap and supports Windows copy-truncate fallback", () => {
    const dir = makeTmpDir("cyberstar-log-");
    const logPath = resolveLogPath(dir);

    // Below threshold -> no rotation
    fs.writeFileSync(logPath, "small log\n", "utf-8");
    const r0 = rotateLogFile(logPath, { maxBytes: 1024, maxBackups: 2 });
    expect(r0.rotated).toBe(false);

    // Exceed threshold -> renames to .1
    const payload1 = "A".repeat(2048);
    fs.writeFileSync(logPath, payload1, "utf-8");
    const r1 = rotateLogFile(logPath, { maxBytes: 1024, maxBackups: 2 });
    expect(r1.rotated).toBe(true);
    expect(fs.existsSync(logPath)).toBe(false);
    expect(fs.readFileSync(`${logPath}.1`, "utf-8")).toBe(payload1);

    // Second rotation with copy-truncate fallback (simulates locked Windows cmd >> handle)
    const payload2 = "B".repeat(2048);
    fs.writeFileSync(logPath, payload2, "utf-8");
    const r2 = rotateLogFile(logPath, {
      maxBytes: 1024,
      maxBackups: 2,
      forceCopyTruncate: true,
    });
    expect(r2.rotated).toBe(true);
    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.statSync(logPath).size).toBe(0);
    expect(fs.readFileSync(`${logPath}.1`, "utf-8")).toBe(payload2);
    expect(fs.readFileSync(`${logPath}.2`, "utf-8")).toBe(payload1);

    // Third rotation respects maxBackups = 2 (no .3 left behind)
    const payload3 = "C".repeat(2048);
    fs.writeFileSync(logPath, payload3, "utf-8");
    const r3 = rotateLogFile(logPath, { maxBytes: 1024, maxBackups: 2 });
    expect(r3.rotated).toBe(true);
    expect(fs.readFileSync(`${logPath}.1`, "utf-8")).toBe(payload3);
    expect(fs.readFileSync(`${logPath}.2`, "utf-8")).toBe(payload2);
    expect(fs.existsSync(`${logPath}.3`)).toBe(false);
  });

  it("prunes aged events and terminal ai_commands while protecting active tasks via runMaintenance", () => {
    const dir = makeTmpDir("cyberstar-maint-");
    const rt = new CyberStarRuntime({ dataDir: dir });

    try {
      const oldIso = new Date(Date.now() - 90 * 86_400_000).toISOString();
      const nowIso = new Date().toISOString();

      // Seed oversized log file
      fs.writeFileSync(resolveLogPath(dir), "X".repeat(4096), "utf-8");

      // Seed 1 old event + 1 fresh event
      rt.storage.insertEvent({
        externalId: "ext_old",
        source: "mac_wechat",
        appBundle: "com.tencent.xinWeChat",
        sender: "旧同事",
        subtitle: "",
        body: "90 天前的消息",
        maskedBody: "90 天前的消息",
        receivedAt: oldIso,
        status: "forwarded",
        urgency: "normal",
        reason: "ok",
        aiSummary: "",
        feishuMessageId: "",
        errorMessage: "",
        createdAt: oldIso,
      });
      rt.storage.insertEvent({
        externalId: "ext_new",
        source: "mac_wechat",
        appBundle: "com.tencent.xinWeChat",
        sender: "当前同事",
        subtitle: "",
        body: "今天的消息",
        maskedBody: "今天的消息",
        receivedAt: nowIso,
        status: "forwarded",
        urgency: "normal",
        reason: "ok",
        aiSummary: "",
        feishuMessageId: "",
        errorMessage: "",
        createdAt: nowIso,
      });

      const baseCmd = {
        sourceChannel: "console" as const,
        chatId: "",
        chatName: "控制台",
        chatType: "p2p" as const,
        isBotDm: false,
        parentMessageId: "",
        linkedDraftId: 0,
        linkedChatId: "",
        linkedChatName: "",
        linkedChatType: "p2p" as const,
        linkedSenderName: "",
        rawText: "/ai test",
        instruction: "test",
        engine: "codex_cli" as const,
        commitMode: "confirm_before_commit" as const,
        directCommitRequested: false,
        projectId: 0,
        projectName: "demo",
        projectRootPath: "",
        vcsType: "git" as const,
        vcsBranch: "main",
        summary: "",
        analysis: "",
        verification: "",
        commitMessage: "",
        suggestedChatReply: "",
        changedFiles: [],
        diffPreview: "",
        commitHash: "",
        pushed: false,
        replySent: false,
        cardMessageId: "",
        errorMessage: "",
        durationMs: 0,
      };

      // Seed 1 old terminal command (should be pruned) + 1 old awaiting_confirm command (MUST survive)
      rt.storage.insertAiCommand({
        ...baseCmd,
        feishuMessageId: "cmd_old_done",
        status: "committed",
        createdAt: oldIso,
        updatedAt: oldIso,
      });
      rt.storage.insertAiCommand({
        ...baseCmd,
        feishuMessageId: "cmd_old_active",
        status: "awaiting_confirm",
        createdAt: oldIso,
        updatedAt: oldIso,
      });

      const summary = rt.runMaintenance({
        logMaxBytes: 1024,
        logMaxBackups: 2,
        eventsRetentionDays: 30,
        aiCommandsRetentionDays: 60,
      });

      expect(summary.logRotated).toBe(true);
      expect(summary.deletedEvents).toBe(1);
      expect(summary.deletedAiCommands).toBe(1);

      const remainingEvents = rt.storage.listEvents({ limit: 50 });
      expect(remainingEvents.map((e) => e.externalId)).toEqual(["ext_new"]);

      const remainingCmds = rt.storage.listAiCommands({ limit: 50 });
      expect(remainingCmds.map((c) => c.feishuMessageId)).toEqual(["cmd_old_active"]);
    } finally {
      rt.storage.close();
    }
  });

  it("extracts bilingual tokens, ranks inverted-index searches with IDF, backfills legacy rows, and escapes LIKE wildcards", () => {
    // Tokenizer unit checks
    const tokens = extractIndexTokens([
      { text: "飞书副驾 FeishuCopilot 评审", weight: 6 },
      { text: "优化 order_id 查询", weight: 2 },
    ]);
    expect(tokens.get("飞书")).toBe(6);
    expect(tokens.get("飞书副")).toBe(6);
    expect(tokens.get("评审")).toBe(6);
    expect(tokens.get("feishucopilot")).toBe(6);
    expect(tokens.get("feishu")).toBe(6);
    expect(tokens.get("copilot")).toBe(6);
    expect(tokens.get("order")).toBe(2);
    expect(nextLexPrefix("abc")).toBe("abd");
    expect(parseSearchQuery("飞书 cop").canUseIndex).toBe(true);
    expect(parseSearchQuery("王").canUseIndex).toBe(false);

    const dir = makeTmpDir("cyberstar-search-");
    const dbPath = path.join(dir, "cyberstar.db");
    const storage = new Storage(dbPath);

    try {
      // Insert several memories where "接口" is common and "支付网关" is rare
      for (let i = 0; i < 6; i += 1) {
        storage.insertMemory({
          category: "fact",
          title: `通用接口文档说明 ${i}`,
          content: "日常同步记录",
          contactName: "普通同事",
          chatId: "",
          chatName: "",
          sourceType: "manual",
          sourceRef: "",
          dueText: "",
          status: "open",
          importance: "normal",
          tags: ["接口"],
        });
      }
      const rareMem = storage.insertMemory({
        category: "commitment",
        title: "支付网关回调签名修复",
        content: "排查 FeishuCopilot 与 compileJava 报错",
        contactName: "产品小王",
        chatId: "",
        chatName: "",
        sourceType: "manual",
        sourceRef: "",
        dueText: "明早10点",
        status: "open",
        importance: "high",
        tags: ["支付网关", "紧急"],
      });

      // CJK 2-gram + ASCII prefix indexed search
      const hits1 = storage.listMemories({ search: "支付 feish" });
      expect(hits1.map((m) => m.id)).toEqual([rareMem.id]);

      // Single-char fallback works seamlessly
      const hitsSingle = storage.listMemories({ search: "王" });
      expect(hitsSingle.map((m) => m.id)).toEqual([rareMem.id]);

      // Context recall ranks rare keyword match first
      const recalled = storage.recallMemoriesForContext({
        keywords: ["接口", "支付网关"],
        limit: 3,
      });
      expect(recalled[0]?.id).toBe(rareMem.id);

      // Update refreshes tokens cleanly
      storage.updateMemory(rareMem.id, { title: "风控引擎限流改造", tags: ["风控引擎"] });
      expect(storage.listMemories({ search: "支付网关" })).toHaveLength(0);
      expect(storage.listMemories({ search: "风控引擎" }).map((m) => m.id)).toEqual([rareMem.id]);

      // Delete cascades tokens out of memory_search_tokens
      expect(storage.deleteMemory(rareMem.id)).toBe(true);
      expect(storage.listMemories({ search: "风控引擎" })).toHaveLength(0);

      // listEvents escapes SQL LIKE wildcards (% and _)
      const nowIso = new Date().toISOString();
      storage.insertEvent({
        externalId: "e1",
        source: "mac_wechat",
        appBundle: "",
        sender: "监控告警",
        subtitle: "",
        body: "CPU 飙升至 100% 请处理",
        maskedBody: "CPU 飙升至 100% 请处理",
        receivedAt: nowIso,
        status: "forwarded",
        urgency: "high",
        reason: "",
        aiSummary: "",
        feishuMessageId: "",
        errorMessage: "",
        createdAt: nowIso,
      });
      storage.insertEvent({
        externalId: "e2",
        source: "mac_wechat",
        appBundle: "",
        sender: "监控告警",
        subtitle: "",
        body: "CPU 正常 1000 次请求",
        maskedBody: "CPU 正常 1000 次请求",
        receivedAt: nowIso,
        status: "forwarded",
        urgency: "normal",
        reason: "",
        aiSummary: "",
        feishuMessageId: "",
        errorMessage: "",
        createdAt: nowIso,
      });
      const pctEvents = storage.listEvents({ search: "100%" });
      expect(pctEvents.map((e) => e.externalId)).toEqual(["e1"]);

      // listReplySamples searches both contactName and message body
      storage.insertReplySample({
        chatId: "oc_1",
        chatName: "研发群",
        chatType: "group",
        contactName: "张工",
        incomingText: "灰度发布准备好了吗",
        aiDraft: "准备好了",
        finalReply: "灰度开关已就绪，随时可切量",
        wasEdited: true,
        draftId: 1,
      });
      expect(storage.listReplySamples({ contactName: "灰度开关" })).toHaveLength(1);
    } finally {
      storage.close();
    }

    // Verify automatic startup backfill when upgrading a DB with missing index version
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("DELETE FROM memory_search_tokens; DELETE FROM kv_store WHERE key = 'memory_search_index_version';");
    rawDb.close();

    const reopened = new Storage(dbPath);
    try {
      const hitsAfterBackfill = reopened.listMemories({ search: "通用接口" });
      expect(hitsAfterBackfill.length).toBe(6);
    } finally {
      reopened.close();
    }
  });

  it("indexes and discovers local projects asynchronously via API and guards OAuth callback XSS", async () => {
    const dataDir = makeTmpDir("cyberstar-api-p4-");
    const workspaceRoot = makeTmpDir("cyberstar-ws-");
    const repoDir = path.join(workspaceRoot, "demo-async-repo");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "demo-async-repo", dependencies: { typescript: "^5.0.0" } }),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(repoDir, "src", "billingService.ts"),
      "export function calculateInvoiceTotal(cents: number) { return cents; }\n",
      "utf-8",
    );

    const rt = new CyberStarRuntime({ dataDir });
    const app = createApp(rt);

    try {
      // 1. Async discover projects in parent directory
      const discRes = await app.request("/api/memory/projects/discover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentDir: workspaceRoot }),
      });
      expect(discRes.status).toBe(200);
      const disc = (await discRes.json()) as {
        ok: boolean;
        items: Array<{ name: string; rootPath: string; alreadyRegistered: boolean }>;
      };
      expect(disc.ok).toBe(true);
      expect(disc.items.some((p) => p.name === "demo-async-repo" && !p.alreadyRegistered)).toBe(true);

      // 2. Async add & index project
      const addRes = await app.request("/api/memory/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rootPath: repoDir,
          aliases: ["计费服务", "billing"],
        }),
      });
      expect(addRes.status).toBe(200);
      const added = (await addRes.json()) as {
        ok: boolean;
        item: { id: number; name: string; fileCount: number; techStack: string[] };
      };
      expect(added.ok).toBe(true);
      expect(added.item.fileCount).toBeGreaterThanOrEqual(2);
      expect(added.item.techStack).toContain("TypeScript");

      // 3. Async incremental reindex preserves extracted headings
      const reindexRes = await app.request(`/api/memory/projects/${added.item.id}/reindex`, {
        method: "POST",
      });
      expect(reindexRes.status).toBe(200);
      const reindexed = (await reindexRes.json()) as { ok: boolean; item: { fileCount: number } };
      expect(reindexed.ok).toBe(true);
      expect(reindexed.item.fileCount).toBe(added.item.fileCount);

      const files = rt.storage.listProjectFiles(added.item.id);
      const billingFile = files.find((f) => f.relPath === "src/billingService.ts");
      expect(billingFile?.headings).toContain("calculateInvoiceTotal");

      // 4. OAuth callback escapes reflected error payload (XSS prevention) and emits CSP
      const xssRes = await app.request(
        "/api/copilot/oauth/callback?error=%3Cscript%3Ealert(1)%3C%2Fscript%3E",
      );
      expect(xssRes.status).toBe(400);
      const html = await xssRes.text();
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(xssRes.headers.get("content-security-policy")).toBeTruthy();

      // 5. Delete project cleans up
      const delRes = await app.request(`/api/memory/projects/${added.item.id}`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);
      expect(rt.storage.listLocalProjects()).toHaveLength(0);
    } finally {
      await rt.stop();
    }
  });
});
