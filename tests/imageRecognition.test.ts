import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AITriageClient } from "../src/server/core/ai.js";
import {
  detectImageMimeType,
  extractFeishuMessageImageKeys,
  injectImageDescriptionsIntoText,
  type FeishuUserMessageItem,
} from "../src/server/core/feishuUser.js";
import { CyberStarRuntime } from "../src/server/runtime.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-img-rec-"));
  tmpDirs.push(dir);
  return dir;
}

// Minimal valid 1x1 transparent PNG bytes
const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const SAMPLE_GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "binary");
const SAMPLE_WEBP = Buffer.from("RIFF\x12\x00\x00\x00WEBPVP8 ", "binary");

afterEach(() => {
  vi.restoreAllMocks();
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Chat Image Recognition (Feishu + Multimodal AI + Copilot)", () => {
  it("extracts safe image keys from image/post messages and excludes stickers or unsafe keys", () => {
    expect(
      extractFeishuMessageImageKeys("image", JSON.stringify({ image_key: "img_v3_02abc_123" })),
    ).toEqual(["img_v3_02abc_123"]);

    expect(
      extractFeishuMessageImageKeys(
        "post",
        JSON.stringify({
          title: "报错截图",
          content: [
            [{ tag: "img", image_key: "img_v3_first" }],
            [
              { tag: "text", text: "刚出现的" },
              { tag: "img", image_key: "img_v3_second" },
            ],
          ],
        }),
      ),
    ).toEqual(["img_v3_first", "img_v3_second"]);

    expect(
      extractFeishuMessageImageKeys(
        "post",
        JSON.stringify({
          zh_cn: {
            title: "",
            content: [[{ tag: "img", image_key: "img_v3_locale_zh" }]],
          },
        }),
      ),
    ).toEqual(["img_v3_locale_zh"]);

    expect(
      extractFeishuMessageImageKeys("sticker", JSON.stringify({ file_key: "sticker_123" })),
    ).toEqual([]);

    expect(
      extractFeishuMessageImageKeys("image", JSON.stringify({ image_key: "../etc/passwd" })),
    ).toEqual([]);
  });

  it("sniffs image MIME types from magic bytes even when Content-Type is octet-stream", () => {
    expect(detectImageMimeType(SAMPLE_PNG, "application/octet-stream")).toBe("image/png");
    expect(detectImageMimeType(SAMPLE_JPEG, null)).toBe("image/jpeg");
    expect(detectImageMimeType(SAMPLE_GIF, "")).toBe("image/gif");
    expect(detectImageMimeType(SAMPLE_WEBP, "application/octet-stream")).toBe("image/webp");
    expect(detectImageMimeType(Buffer.from('{"code":234003,"msg":"File not in msg"}'), "application/json")).toBeNull();
  });

  it("injects recognized image descriptions into single and multi-image message text cleanly", () => {
    expect(injectImageDescriptionsIntoText("[图片]", ["终端显示 ping 丢包率 18%"])).toBe(
      "[图片识别：终端显示 ping 丢包率 18%]",
    );
    expect(
      injectImageDescriptionsIntoText("[图片]\n@示例同事丁 刚刚出现的", ["网络连接异常错误码 10002"]),
    ).toBe("[图片识别：网络连接异常错误码 10002]\n@示例同事丁 刚刚出现的");
    expect(
      injectImageDescriptionsIntoText("前\n[图片]\n中\n[图片]", [null, "第二张图正常"]),
    ).toBe("前\n[图片]\n中\n[图片2识别：第二张图正常]");
    expect(injectImageDescriptionsIntoText("纯文字", ["附加图说明"])).toBe(
      "纯文字\n[图片识别：附加图说明]",
    );
  });

  it("downloads message image resources with reactive token refresh and byte-size protection", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();
    try {
      rt.configManager.updateFromPatch({
        feishu: { appId: "cli_test", appSecret: "sec_test", domain: "feishu" },
      });

      const tokenSpy = vi
        .spyOn(rt.feishuUser, "getValidAccessToken")
        .mockResolvedValueOnce("u-expired-token")
        .mockResolvedValueOnce("u-fresh-token");

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ code: 99991668, msg: "token expired" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          }),
        )
        .mockResolvedValueOnce(
          new Response(SAMPLE_PNG, {
            status: 200,
            headers: { "Content-Type": "application/octet-stream" },
          }),
        );

      const downloaded = await rt.feishuUser.downloadMessageImage("om_msg_1", "img_v3_test_1");
      expect(downloaded.mimeType).toBe("image/png");
      expect(downloaded.sizeBytes).toBe(SAMPLE_PNG.length);
      expect(downloaded.data.equals(SAMPLE_PNG)).toBe(true);
      expect(tokenSpy).toHaveBeenCalledTimes(2);
      expect(tokenSpy).toHaveBeenNthCalledWith(2, { forceRefresh: true });
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(
        "/open-apis/im/v1/messages/om_msg_1/resources/img_v3_test_1?type=image",
      );

      // Oversized image must be rejected
      vi.spyOn(rt.feishuUser, "getValidAccessToken").mockResolvedValueOnce("u-fresh-token");
      fetchSpy.mockResolvedValueOnce(
        new Response(Buffer.alloc(16), {
          status: 200,
          headers: { "Content-Length": String(20 * 1024 * 1024) },
        }),
      );
      await expect(
        rt.feishuUser.downloadMessageImage("om_msg_2", "img_v3_huge", { maxBytes: 128 * 1024 }),
      ).rejects.toThrow(/体积/);
    } finally {
      await rt.stop();
    }
  });

  it("recognizes chat images via OpenAI Chat Completions and falls back seamlessly to Responses API", async () => {
    const ai = new AITriageClient(() => ({
      provider: "openai",
      enabled: true,
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test-123",
      model: "gpt-vision-test",
      reasoningEffort: "default",
      cliBin: "",
      timeoutSeconds: 15,
      systemPrompt: "",
    }));

    // 1) Chat Completions multimodal format
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "终端 ping 192.0.2.42 输出：发送 100 包丢失 12 包（12% 丢包），平均延迟 95ms。",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res1 = await ai.recognizeChatImage({
      image: { mimeType: "image/png", data: SAMPLE_PNG },
      chatName: "网络排查群",
      senderName: "示例同事丙",
      accompanyingText: "@示例同事丁 刚刚出现的",
    });
    expect(res1.ok).toBe(true);
    expect(res1.description).toContain("192.0.2.42");
    expect(res1.description).toContain("12% 丢包");

    const chatBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const userContent = chatBody.messages[1]?.content as Array<Record<string, unknown>>;
    expect(Array.isArray(userContent)).toBe(true);
    expect(userContent[0]?.type).toBe("text");
    expect(userContent[1]?.type).toBe("image_url");
    expect(
      ((userContent[1]?.image_url as { url: string })?.url ?? "").startsWith(
        "data:image/png;base64,",
      ),
    ).toBe(true);

    // 2) Fallback to OpenAI Responses API (`input_text` + `input_image`) on HTTP 404
    fetchSpy
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            output_text: "报错截图：NullPointerException at RewardChecker.java:88。",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    const res2 = await ai.recognizeChatImage({
      image: { mimeType: "image/png", data: SAMPLE_PNG },
      senderName: "测试同事",
    });
    expect(res2.ok).toBe(true);
    expect(res2.description).toContain("RewardChecker.java:88");

    const responsesBody = JSON.parse(String(fetchSpy.mock.calls[2]?.[1]?.body)) as {
      input: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(responsesBody.input[0]?.content[0]?.type).toBe("input_text");
    expect(responsesBody.input[0]?.content[1]?.type).toBe("input_image");
    expect(String(responsesBody.input[0]?.content[1]?.image_url)).toMatch(
      /^data:image\/png;base64,/,
    );
  });

  it("recognizes unread/context/merge_forward images, caches by imageKey, handles /ai & legacy drafts, and degrades gracefully on error", async () => {
    const rt = new CyberStarRuntime({ dataDir: makeTmpDir() });
    await rt.start();

    try {
      rt.configManager.updateFromPatch({
        ai: {
          provider: "openai",
          enabled: true,
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-test",
          model: "gpt-vision-test",
        },
        feishu: {
          appId: "cli_test",
          appSecret: "sec_test",
          receiveId: "ou_me",
          receiveIdType: "open_id",
        },
        feishuCopilot: {
          enableImageRecognition: true,
          reactionRecallEnabled: true,
        },
      });

      vi.spyOn(rt.feishuUser, "getSafeStatus").mockReturnValue({
        authorized: true,
        userName: "测试本人",
        openId: "ou_me",
        email: "me@example.com",
        scopes: [
          "offline_access",
          "im:chat:read",
          "im:chat.user_setting:read",
          "im:message:readonly",
          "im:message.p2p_msg:get_as_user",
          "im:message.group_msg:get_as_user",
          "im:message.reactions:read",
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

      const now = Date.now();

      // ---- Scenario 1: Unread image + context image + SQLite cache reuse ----
      vi.spyOn(rt.feishuUser, "listUserChats").mockResolvedValue([
        {
          chatId: "oc_p2p_img",
          name: "测试用户甲",
          chatType: "p2p",
          p2pTargetId: "ou_demo_user",
          external: false,
        },
      ]);

      const msgPrevImg: FeishuUserMessageItem = {
        messageId: "om_prev_img",
        chatId: "oc_p2p_img",
        msgType: "image",
        text: "[图片]",
        senderId: "ou_demo_user",
        senderType: "user",
        senderName: "测试用户甲",
        createdAtMs: now - 60_000,
        createdAtIso: new Date(now - 60_000).toISOString(),
        deleted: false,
        threadId: "",
        images: [{ messageId: "om_prev_img", imageKey: "img_v3_prev_err" }],
      };
      const msgUnreadPost: FeishuUserMessageItem = {
        messageId: "om_unread_post",
        chatId: "oc_p2p_img",
        msgType: "post",
        text: "[图片]\n帮我看下这个报错",
        senderId: "ou_demo_user",
        senderType: "user",
        senderName: "测试用户甲",
        createdAtMs: now - 10_000,
        createdAtIso: new Date(now - 10_000).toISOString(),
        deleted: false,
        threadId: "",
        images: [{ messageId: "om_unread_post", imageKey: "img_v3_unread_err" }],
      };

      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([msgPrevImg, msgUnreadPost]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([
          ["om_prev_img", true],
          ["om_unread_post", false],
        ]),
      );
      vi.spyOn(rt.feishuUser, "batchQueryMessageReactions").mockResolvedValue(new Map());

      const downloadSpy = vi
        .spyOn(rt.feishuUser, "downloadMessageImage")
        .mockImplementation(async (messageId, imageKey) => ({
          messageId,
          imageKey,
          mimeType: "image/png",
          data: SAMPLE_PNG,
          sizeBytes: SAMPLE_PNG.length,
        }));

      const recognizeSpy = vi
        .spyOn(rt.ai, "recognizeChatImage")
        .mockImplementation(async ({ accompanyingText }) => ({
          ok: true,
          description: accompanyingText?.includes("帮我看下")
            ? "控制台报错：HTTP 502 Bad Gateway (/api/login)"
            : "上一张日志截图显示数据库连接池耗尽",
        }));

      const draftSpy = vi.spyOn(rt.ai, "draftFeishuReply").mockImplementation(async (inp) => ({
        shouldNotify: true,
        urgency: "high",
        summary: `收到报错截图：${inp.messageText.slice(0, 40)}`,
        suggestedReply: "看到截图里报 502 且连接池耗尽，我马上排查登录接口。",
        suggestedReaction: "",
        reason: "识别到接口报错截图",
      }));

      const scan1 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan1.ok).toBe(true);
      expect(scan1.draftsCreated).toBe(1);
      expect(downloadSpy).toHaveBeenCalledTimes(2);
      expect(recognizeSpy).toHaveBeenCalledTimes(2);

      const d1 = scan1.drafts[0];
      expect(d1.originalText).toContain("[图片识别：控制台报错：HTTP 502 Bad Gateway (/api/login)]");
      expect(d1.originalText).toContain("帮我看下这个报错");
      expect(d1.aiReason).toContain("🖼️ 已识别 2 张图片");

      // Verify recentContext passed to draftFeishuReply also received the preceding recognized screenshot!
      const draftCallArgs = draftSpy.mock.calls[0]?.[0];
      expect(
        draftCallArgs?.recentContext?.some((c) =>
          c.text.includes("[图片识别：上一张日志截图显示数据库连接池耗尽]"),
        ),
      ).toBe(true);

      // Verify SQLite cache hit: reaction recall on `om_prev_img` must NOT re-download or re-call vision!
      vi.spyOn(rt.feishuUser, "batchQueryMessageReactions").mockResolvedValue(
        new Map([
          [
            "om_prev_img",
            [
              {
                reactionId: "r_recall_1",
                emojiType: "Typing",
                operatorId: "ou_me",
                operatorType: "user",
                actionTimeMs: now,
              },
            ],
          ],
        ]),
      );
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([
          ["om_prev_img", true],
          ["om_unread_post", true],
        ]),
      );

      const scan2 = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scan2.reactionRecalled).toBe(1);
      expect(scan2.drafts[0]?.originalText).toContain("数据库连接池耗尽");
      // Still 2 total calls — 100% served from SQLite feishu_image_cache!
      expect(downloadSpy).toHaveBeenCalledTimes(2);
      expect(recognizeSpy).toHaveBeenCalledTimes(2);

      // ---- Scenario 2: merge_forward container downloads child image using container messageId ----
      const mergeMsg: FeishuUserMessageItem = {
        messageId: "om_merge_container",
        chatId: "oc_p2p_img",
        msgType: "merge_forward",
        text: "[合并转发消息]",
        senderId: "ou_demo_user",
        senderType: "user",
        senderName: "测试用户甲",
        createdAtMs: now - 5_000,
        createdAtIso: new Date(now - 5_000).toISOString(),
        deleted: false,
        threadId: "",
      };
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([mergeMsg]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([["om_merge_container", false]]),
      );
      vi.spyOn(rt.feishuUser, "batchQueryMessageReactions").mockResolvedValue(new Map());
      vi.spyOn(rt.feishuUser, "getMessageItems").mockResolvedValue([
        mergeMsg,
        {
          messageId: "om_merge_child_1",
          chatId: "oc_p2p_img",
          msgType: "image",
          text: "[图片]",
          senderId: "ou_other",
          senderType: "user",
          senderName: "运维同学",
          createdAtMs: now - 8_000,
          createdAtIso: new Date(now - 8_000).toISOString(),
          deleted: false,
          threadId: "",
          images: [{ messageId: "om_merge_child_1", imageKey: "img_v3_forwarded" }],
        },
      ]);
      recognizeSpy.mockResolvedValueOnce({
        ok: true,
        description: "监控告警图：CPU 使用率飙升至 98%",
      });

      const scanMerge = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scanMerge.draftsCreated).toBe(1);
      expect(downloadSpy).toHaveBeenLastCalledWith("om_merge_container", "img_v3_forwarded");
      expect(scanMerge.drafts[0]?.originalText).toContain("CPU 使用率飙升至 98%");

      // ---- Scenario 3: Graceful degradation when vision model rejects image (HTTP 400) ----
      const failMsg: FeishuUserMessageItem = {
        messageId: "om_fail_img",
        chatId: "oc_p2p_img",
        msgType: "image",
        text: "[图片]",
        senderId: "ou_demo_user",
        senderType: "user",
        senderName: "测试用户甲",
        createdAtMs: now - 3_000,
        createdAtIso: new Date(now - 3_000).toISOString(),
        deleted: false,
        threadId: "",
        images: [{ messageId: "om_fail_img", imageKey: "img_v3_vision_fail" }],
      };
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([failMsg]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([["om_fail_img", false]]),
      );
      recognizeSpy.mockResolvedValueOnce({
        ok: false,
        description: "",
        error: "HTTP 400: model does not support image_url",
      });

      const scanFail = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scanFail.ok).toBe(true);
      expect(scanFail.draftsCreated).toBe(1);
      expect(scanFail.drafts[0]?.originalText).toBe("[图片]");
      expect(scanFail.drafts[0]?.aiReason).toContain("当前模型可能不支持识图");

      // ---- Scenario 4: On-demand enrichment when regenerating an old `[图片]` draft ----
      const legacyDraft = rt.storage.insertCopilotDraft({
        feishuMessageId: "om_legacy_img_1",
        chatId: "oc_p2p_img",
        chatName: "测试用户甲",
        chatType: "p2p",
        senderId: "ou_demo_user",
        senderName: "测试用户甲",
        originalText: "[图片]",
        messageCreatedAt: new Date(now - 2_000).toISOString(),
        urgency: "normal",
        aiSummary: "发来一张图片，暂无法查看内容。",
        aiReason: "旧版草稿",
        suggestedReply: "收到",
        editedReply: "",
        cardMessageId: "",
        replyMessageId: "",
        status: "pending",
        errorMessage: "",
        createdAt: new Date(now - 2_000).toISOString(),
        updatedAt: new Date(now - 2_000).toISOString(),
      });
      vi.spyOn(rt.feishuUser, "getMessageItems").mockResolvedValueOnce([
        {
          messageId: "om_legacy_img_1",
          chatId: "oc_p2p_img",
          msgType: "image",
          text: "[图片]",
          senderId: "ou_demo_user",
          senderType: "user",
          senderName: "测试用户甲",
          createdAtMs: now - 2_000,
          createdAtIso: new Date(now - 2_000).toISOString(),
          deleted: false,
          threadId: "",
          images: [{ messageId: "om_legacy_img_1", imageKey: "img_v3_legacy" }],
        },
      ]);
      recognizeSpy.mockResolvedValueOnce({
        ok: true,
        description: "聚餐地址截图：周五晚 7 点老街火锅",
      });

      const regen = await rt.copilot.regenerateDraft(legacyDraft.id, undefined, "concise", {
        skipPatchCard: true,
      });
      expect(regen.originalText).toBe("[图片识别：聚餐地址截图：周五晚 7 点老街火锅]");

      // ---- Scenario 5: /ai command polling enriches colleague's preceding screenshot in recentMessages ----
      const enqueueSpy = vi
        .spyOn(rt.aiCommands, "enqueueCommand")
        .mockResolvedValue(null);
      const aiCmdMsg: FeishuUserMessageItem = {
        messageId: "om_self_aicmd",
        chatId: "oc_p2p_img",
        msgType: "text",
        text: "/ai 修复上面截图里的报错",
        senderId: "ou_me",
        senderType: "user",
        senderName: "测试本人",
        createdAtMs: now,
        createdAtIso: new Date(now).toISOString(),
        deleted: false,
        threadId: "",
      };
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([msgPrevImg, aiCmdMsg]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(new Map());

      await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      const enqArg = enqueueSpy.mock.calls[0]?.[0];
      expect(
        enqArg?.recentMessages?.some((m) => m.text.includes("数据库连接池耗尽")),
      ).toBe(true);

      // ---- Scenario 6: Stale (>10min old) read context image is NOT downloaded for an unrelated text message ----
      const callsBeforeStale = downloadSpy.mock.calls.length;
      const staleCtxImg: FeishuUserMessageItem = {
        messageId: "om_stale_ctx_img",
        chatId: "oc_p2p_img",
        msgType: "image",
        text: "[图片]",
        senderId: "ou_demo_user",
        senderType: "user",
        senderName: "测试用户甲",
        createdAtMs: now - 3 * 60 * 60_000,
        createdAtIso: new Date(now - 3 * 60 * 60_000).toISOString(),
        deleted: false,
        threadId: "",
        images: [{ messageId: "om_stale_ctx_img", imageKey: "img_v3_stale_3h" }],
      };
      const unrelatedTextMsg: FeishuUserMessageItem = {
        messageId: "om_unrelated_text",
        chatId: "oc_p2p_img",
        msgType: "text",
        text: "今晚一起吃饭吗？",
        senderId: "ou_demo_user",
        senderType: "user",
        senderName: "测试用户甲",
        createdAtMs: now + 500,
        createdAtIso: new Date(now + 500).toISOString(),
        deleted: false,
        threadId: "",
      };
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([staleCtxImg, unrelatedTextMsg]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([
          ["om_stale_ctx_img", true],
          ["om_unrelated_text", false],
        ]),
      );
      const scanStale = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scanStale.draftsCreated).toBe(1);
      expect(downloadSpy.mock.calls.length).toBe(callsBeforeStale);

      // ---- Scenario 7: Respects enableImageRecognition = false ----
      rt.configManager.updateFromPatch({
        feishuCopilot: { enableImageRecognition: false },
      });
      const callsBefore = downloadSpy.mock.calls.length;
      const skippedImgMsg: FeishuUserMessageItem = {
        messageId: "om_disabled_img",
        chatId: "oc_p2p_img",
        msgType: "image",
        text: "[图片]",
        senderId: "ou_demo_user",
        senderType: "user",
        senderName: "测试用户甲",
        createdAtMs: now + 1000,
        createdAtIso: new Date(now + 1000).toISOString(),
        deleted: false,
        threadId: "",
        images: [{ messageId: "om_disabled_img", imageKey: "img_v3_should_skip" }],
      };
      vi.spyOn(rt.feishuUser, "listChatMessages").mockResolvedValue([skippedImgMsg]);
      vi.spyOn(rt.feishuUser, "batchGetReadStatus").mockResolvedValue(
        new Map([["om_disabled_img", false]]),
      );

      const scanDisabled = await rt.copilot.scanUnreadMessages({ dryRun: true });
      expect(scanDisabled.draftsCreated).toBe(1);
      expect(scanDisabled.drafts[0]?.originalText).toBe("[图片]");
      expect(downloadSpy.mock.calls.length).toBe(callsBefore);
    } finally {
      await rt.stop();
    }
  });
});
