import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AIConfig,
  AITriageResult,
  CopilotChatType,
  CopilotDraftResult,
  CopilotRewriteStyle,
  MemoryCategory,
  NotificationEvent,
  Urgency,
} from "../../shared/schemas.js";
import {
  DEFAULT_COPILOT_SYSTEM_PROMPT,
  normalizeFeishuEmojiType,
} from "../../shared/schemas.js";
import {
  assertSafeWindowsCmdArgs,
  extractBalancedJsonObject,
  killProcessTree,
  originsMatch,
  resolveWindowsExecutable,
  sanitizeChildEnv,
  validateCliBinary,
  validateHttpUrl,
  validateModelName,
} from "./security.js";

const ALLOWED_CLI_BIN_RE = /^(?:agy|antigravity|codex|claude)(?:[._-][A-Za-z0-9._-]+)?$/i;
const MAX_CLI_CAPTURE_BYTES = 512 * 1024;
const KEEP_CLI_TAIL_BYTES = 256 * 1024;

function appendBoundedOutput(current: string, chunk: string): string {
  const next = current + chunk;
  if (next.length <= MAX_CLI_CAPTURE_BYTES) return next;
  return (
    next.slice(0, MAX_CLI_CAPTURE_BYTES - KEEP_CLI_TAIL_BYTES) +
    "\n...[truncated]...\n" +
    next.slice(-KEEP_CLI_TAIL_BYTES)
  );
}

const REACTION_PROMPT_EXTENSION =
  "\n\n【表情回复建议】如果对方消息只需要简短表态（如收到、好的、点赞、在看、感谢、恭喜、+1、LGTM），请额外在返回 JSON 中填写 `suggested_reaction`（官方飞书表情代码，仅限：Get、THUMBSUP、OK、OnIt、DONE、THANKS、LGTM、JIAYI、APPLAUSE、HEART、OneSecond、SALUTE、PARTY、SMILE）；如果对方在提具体问题、报错排查或需要文字说明，则 `suggested_reaction` 设为 `\"\"`。";

export function inferHeuristicReaction(messageText: string): string {
  const clean = messageText.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  // Messages asking questions or reporting errors/bugs usually need a text reply rather than pure emoji
  if (/[?？]|怎么|为什么|为啥|能否|可以吗|报错|异常|失败|崩|帮忙看|确认一下|需要你确认/.test(clean)) {
    return "";
  }
  if (/谢谢|感谢|辛苦了|多谢|麻烦你了|thanks|thx/i.test(clean)) {
    return "THANKS";
  }
  if (/恭喜|太棒|牛|厉害|上线成功|发版成功|好消息|赞|nice|awesome/i.test(clean)) {
    return "APPLAUSE";
  }
  if (
    /已修复|修好了?|已解决|解决了|已合并|合入|已上线|上线了|已完成|完成了|搞定了|导表好了|好了|ok了|没问题了/i.test(
      clean,
    )
  ) {
    return "THUMBSUP";
  }
  if (/收到|好的|了解|明白|同步一下|通知|提醒|下午茶|自取|已发|发你了|改到/.test(clean)) {
    return "Get";
  }
  if (/^\+1$|附议|同意/i.test(clean)) {
    return "JIAYI";
  }
  return "";
}

const REWRITE_STYLE_PROMPTS: Record<
  CopilotRewriteStyle,
  { label: string; instruction: string; fallbackP2P: string; fallbackGroup: string }
> = {
  concise: {
    label: "更简短",
    instruction: "请改写成极简干练的一句话中文回复（20字以内，直接明确，不寒暄）。",
    fallbackP2P: "收到，我稍后确认回复。",
    fallbackGroup: "收到，我来跟进。",
  },
  polite: {
    label: "更委婉",
    instruction: "请改写成礼貌、温和、体谅对方的中文回复，既表达收到又留出缓冲空间。",
    fallbackP2P: "好的收到，麻烦你稍等一下，我这边确认好第一时间回复你哈～",
    fallbackGroup: "好的收到，感谢同步，我这边核对一下很快在群里反馈～",
  },
  defer: {
    label: "稍后处理",
    instruction: "请改写成明确告知对方目前正忙、稍后会仔细查看并回复的中文草稿。",
    fallbackP2P: "收到，我现在手头有点事，晚点仔细看完回复你。",
    fallbackGroup: "收到，我现在在忙别的事情，稍后看完在群里同步大家。",
  },
};

export function getRewriteStyleMeta(style: CopilotRewriteStyle) {
  return REWRITE_STYLE_PROMPTS[style];
}

function extractJsonObject(raw: string): Record<string, unknown> {
  return extractBalancedJsonObject(raw);
}

function extractResponsesApiText(data: Record<string, unknown>): string {
  if (typeof data.output_text === "string" && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const output = data.output;
  if (Array.isArray(output)) {
    const parts: string[] = [];
    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      const content = (item as Record<string, unknown>).content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const text = (block as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim()) {
          parts.push(text.trim());
        }
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return "";
}

function spawnCapture(opts: {
  command: string;
  args: string[];
  stdinText?: string;
  timeoutMs: number;
  useShellOnWin?: boolean;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const isWin = process.platform === "win32";
    const env = sanitizeChildEnv();
    let child: ReturnType<typeof spawn>;

    try {
      if (isWin) {
        const resolved = resolveWindowsExecutable(opts.command);
        const fullArgs = [...resolved.prefixArgs, ...opts.args];
        if (resolved.needsCmdShell || (opts.useShellOnWin && resolved.needsCmdShell)) {
          assertSafeWindowsCmdArgs([resolved.command, ...fullArgs]);
          child = spawn("cmd.exe", ["/d", "/s", "/c", resolved.command, ...fullArgs], {
            windowsHide: true,
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });
        } else {
          child = spawn(resolved.command, fullArgs, {
            windowsHide: true,
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });
        }
      } else {
        child = spawn(opts.command, opts.args, {
          detached: true,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
      }
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      reject(new Error(`CLI 调用超时（>${Math.round(opts.timeoutMs / 1000)}s）`));
    }, opts.timeoutMs);

    child.stdout?.setEncoding("utf-8");
    child.stderr?.setEncoding("utf-8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = appendBoundedOutput(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = appendBoundedOutput(stderr, chunk);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when child exits before consuming stdin
      });
      if (opts.stdinText !== undefined) {
        child.stdin.write(opts.stdinText, "utf-8");
      }
      child.stdin.end();
    }
  });
}

function parseJsonSafe(rawText: string, requestUrl: string): Record<string, unknown> {
  try {
    return JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    const trimmed = rawText.trim().slice(0, 80);
    if (/^<!doctype|^<html/i.test(trimmed)) {
      throw new Error(
        `接口返回了网页 HTML 而非 JSON（${requestUrl}），请检查 Base URL 是否漏写了 /v1 等路径前缀`,
      );
    }
    throw new Error(`接口返回了非 JSON 内容（${requestUrl}）：${trimmed}`);
  }
}

export class AITriageClient {
  constructor(private readonly getConfig: () => AIConfig) {}

  isReady(): boolean {
    const cfg = this.getConfig();
    if (!cfg.enabled) return false;
    if (cfg.provider === "agy_cli" || cfg.provider === "codex_cli") {
      return true;
    }
    return Boolean(cfg.apiKey && cfg.baseUrl && cfg.model);
  }

  private async completeViaOpenAI(
    cfg: AIConfig,
    opts: { systemPrompt?: string; userPrompt: string; temperature?: number; maxTokens?: number },
  ): Promise<string> {
    if (!cfg.apiKey || !cfg.baseUrl || !cfg.model) {
      throw new Error("请先填写 Base URL、API Key 与模型名称");
    }

    validateHttpUrl(cfg.baseUrl);
    const base = cfg.baseUrl.trim().replace(/\/+$/, "");
    const chatUrl = `${base}/chat/completions`;
    const responsesUrl = `${base}/responses`;
    const timeoutMs = Math.max(3, cfg.timeoutSeconds) * 1000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const messages: Array<{ role: string; content: string }> = [];
    if (opts.systemPrompt?.trim()) {
      messages.push({ role: "system", content: opts.systemPrompt.trim() });
    }
    messages.push({ role: "user", content: opts.userPrompt });

    const effort =
      cfg.reasoningEffort && cfg.reasoningEffort !== "default"
        ? cfg.reasoningEffort
        : undefined;
    const thinkingActive = Boolean(effort && effort !== "none");

    try {
      const resp = await fetch(chatUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: cfg.model,
          ...(!thinkingActive && opts.temperature !== undefined
            ? { temperature: opts.temperature }
            : {}),
          ...(!thinkingActive && opts.maxTokens !== undefined
            ? { max_tokens: opts.maxTokens }
            : {}),
          ...(effort ? { reasoning_effort: effort } : {}),
          messages,
        }),
        signal: controller.signal,
      });

      if (resp.ok) {
        const rawText = await resp.text();
        const data = parseJsonSafe(rawText, chatUrl) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = (data.choices?.[0]?.message?.content ?? "").trim();
        if (content) return content;
      }

      const firstErrText = !resp.ok
        ? await resp.text().catch(() => "")
        : "模型返回了空内容";

      // Seamless fallback to OpenAI Responses API (/v1/responses) for Responses-only gateways & Codex models
      if (
        resp.status === 400 ||
        resp.status === 404 ||
        resp.status === 405 ||
        resp.status === 422 ||
        resp.status === 501
      ) {
        const controller2 = new AbortController();
        const timer2 = setTimeout(() => controller2.abort(), timeoutMs);
        try {
          const r2 = await fetch(responsesUrl, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${cfg.apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: cfg.model,
              ...(opts.systemPrompt?.trim() ? { instructions: opts.systemPrompt.trim() } : {}),
              input: opts.userPrompt,
              ...(effort ? { reasoning: { effort } } : {}),
              ...(!thinkingActive && opts.maxTokens !== undefined
                ? { max_output_tokens: opts.maxTokens }
                : {}),
            }),
            signal: controller2.signal,
          });
          const rawText2 = await r2.text().catch(() => "");
          if (r2.ok) {
            const data2 = parseJsonSafe(rawText2, responsesUrl);
            const text2 = extractResponsesApiText(data2);
            if (text2) return text2;
          }
          throw new Error(
            `HTTP ${resp.status} (chat) / HTTP ${r2.status} (responses): ${(rawText2 || firstErrText).slice(0, 200)}`,
          );
        } finally {
          clearTimeout(timer2);
        }
      }

      throw new Error(`HTTP ${resp.status}: ${firstErrText.slice(0, 200)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async completeViaAgyCli(
    cfg: AIConfig,
    opts: { systemPrompt?: string; userPrompt: string },
  ): Promise<string> {
    const bin = validateCliBinary(cfg.cliBin, "agy", ALLOWED_CLI_BIN_RE);
    const model = validateModelName(cfg.model);
    const timeoutSec = Math.max(15, Math.round(cfg.timeoutSeconds));
    const rawCombined = opts.systemPrompt?.trim()
      ? `${opts.systemPrompt.trim()}\n\n---\n${opts.userPrompt}`
      : opts.userPrompt;
    // Guard against Windows CreateProcess 32KB command-line length limit
    const combinedPrompt =
      rawCombined.length > 22_000
        ? `${rawCombined.slice(0, 14_000)}\n...(已截断过长上下文)...\n${rawCombined.slice(-7_000)}`
        : rawCombined;

    const args = ["--disable-slash-commands"];
    if (cfg.reasoningEffort && cfg.reasoningEffort !== "default") {
      // agy accepts none|low|medium|high|xhigh|max
      const agyEffort = cfg.reasoningEffort === "minimal" ? "low" : cfg.reasoningEffort;
      args.push("--effort", agyEffort);
    }
    args.push("--print-timeout", `${timeoutSec}s`);
    if (model) {
      args.push("--model", model);
    }
    args.push("--print", combinedPrompt);

    const res = await spawnCapture({
      command: bin,
      args,
      timeoutMs: (timeoutSec + 10) * 1000,
    });
    if (res.code !== 0) {
      throw new Error(
        `agy CLI 返回退出码 ${res.code}：${(res.stderr || res.stdout).trim().slice(0, 220)}`,
      );
    }
    const text = res.stdout.trim();
    if (!text) {
      throw new Error("agy CLI 返回空内容");
    }
    return text;
  }

  private async completeViaCodexCli(
    cfg: AIConfig,
    opts: { systemPrompt?: string; userPrompt: string },
  ): Promise<string> {
    const bin = validateCliBinary(cfg.cliBin, "codex", ALLOWED_CLI_BIN_RE);
    const model = validateModelName(cfg.model);
    const timeoutSec = Math.max(15, Math.round(cfg.timeoutSeconds));
    const combinedPrompt = opts.systemPrompt?.trim()
      ? `${opts.systemPrompt.trim()}\n\n---\n${opts.userPrompt}`
      : opts.userPrompt;

    const outFile = path.join(os.tmpdir(), `cyberstar-codex-${crypto.randomUUID()}.txt`);
    const args = [
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--sandbox",
      "read-only",
    ];
    if (cfg.reasoningEffort && cfg.reasoningEffort !== "default") {
      args.push("-c", `model_reasoning_effort=${cfg.reasoningEffort}`);
    }
    args.push("-o", outFile);
    if (model) {
      args.push("-m", model);
    }
    args.push("-");

    try {
      const res = await spawnCapture({
        command: bin,
        args,
        stdinText: combinedPrompt,
        timeoutMs: (timeoutSec + 10) * 1000,
        useShellOnWin: true,
      });
      const fileOut = fs.existsSync(outFile)
        ? fs.readFileSync(outFile, "utf-8").trim()
        : "";
      if (res.code !== 0 && !fileOut) {
        throw new Error(
          `codex CLI 返回退出码 ${res.code}：${(res.stderr || res.stdout).trim().slice(0, 220)}`,
        );
      }
      const text = fileOut || res.stdout.trim();
      if (!text) {
        throw new Error("codex CLI 返回空内容");
      }
      return text;
    } finally {
      try {
        if (fs.existsSync(outFile)) fs.rmSync(outFile, { force: true });
      } catch {
        // Ignore cleanup error
      }
    }
  }

  private async completeText(
    opts: {
      systemPrompt?: string;
      userPrompt: string;
      temperature?: number;
      maxTokens?: number;
    },
    cfgOverride?: AIConfig,
  ): Promise<string> {
    const cfg = cfgOverride ?? this.getConfig();
    if (cfg.provider === "agy_cli") {
      return this.completeViaAgyCli(cfg, opts);
    }
    if (cfg.provider === "codex_cli") {
      return this.completeViaCodexCli(cfg, opts);
    }
    return this.completeViaOpenAI(cfg, opts);
  }

  async listModels(override?: {
    provider?: AIConfig["provider"];
    baseUrl?: string;
    apiKey?: string;
  }): Promise<{
    ok: boolean;
    models: string[];
    error?: string;
  }> {
    const cfg = this.getConfig();
    const provider = override?.provider ?? cfg.provider;
    if (provider === "agy_cli") {
      return {
        ok: true,
        models: [
          "gemini-4-hydrogen-low",
          "gemini-4-carbon-low",
          "gemini-4-neon-low",
          "claude-sonnet-5-5-low",
        ],
      };
    }
    if (provider === "codex_cli") {
      return {
        ok: true,
        models: ["", "gpt-5.3-codex", "gpt-5.2-codex", "gpt-5-mini"],
      };
    }

    const overrideBase = override?.baseUrl?.trim() || "";
    const rawBase = overrideBase || cfg.baseUrl;
    const baseChangedOrigin =
      Boolean(overrideBase) && Boolean(cfg.baseUrl) && !originsMatch(overrideBase, cfg.baseUrl);
    const apiKey = override?.apiKey?.trim() || (baseChangedOrigin ? "" : cfg.apiKey);
    if (!rawBase || !apiKey) {
      return {
        ok: false,
        models: [],
        error: baseChangedOrigin
          ? "更换了新的 Base URL 域名，为防密钥外泄请显式填写该接口对应的 API Key"
          : "请先填写 Base URL 与 API Key",
      };
    }

    try {
      validateHttpUrl(rawBase);
    } catch (err) {
      return {
        ok: false,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const base = rawBase.trim().replace(/\/+$/, "");
    const modelsUrl = `${base}/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);

    try {
      const resp = await fetch(modelsUrl, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: controller.signal,
      });
      const rawText = await resp.text().catch(() => "");
      if (!resp.ok) {
        return {
          ok: false,
          models: [],
          error: `HTTP ${resp.status} (${modelsUrl}): ${rawText.slice(0, 160)}`,
        };
      }
      const json = parseJsonSafe(rawText, modelsUrl) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ id?: string; name?: string }>;
      };
      const list = Array.isArray(json.data)
        ? json.data.map((m) => String(m.id ?? "").trim())
        : Array.isArray(json.models)
          ? json.models.map((m) => String(m.id ?? m.name ?? "").trim())
          : [];
      const models = Array.from(new Set(list.filter(Boolean))).sort();
      if (models.length === 0) {
        return { ok: false, models: [], error: `接口 ${modelsUrl} 返回了空模型列表` };
      }
      return { ok: true, models };
    } catch (err) {
      return {
        ok: false,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async triage(event: NotificationEvent): Promise<AITriageResult> {
    const cfg = this.getConfig();
    if (!this.isReady()) {
      return {
        shouldNotify: true,
        urgency: "normal",
        summary: "",
        reason: "AI 未启用，按规则放行",
      };
    }

    const userPrompt =
      `来源应用: ${event.appBundle}\n` +
      `发送人/群名: ${event.sender}\n` +
      (event.subtitle ? `副标题: ${event.subtitle}\n` : "") +
      `消息内容: ${event.body}\n`;

    try {
      const content = await this.completeText({
        systemPrompt: cfg.systemPrompt,
        userPrompt,
        temperature: 0.1,
      });
      const parsed = extractJsonObject(content);

      const rawUrgency = parsed.urgency;
      const urgency: Urgency =
        rawUrgency === "high" || rawUrgency === "normal" || rawUrgency === "low"
          ? rawUrgency
          : "normal";

      return {
        shouldNotify:
          typeof parsed.should_notify === "boolean" ? parsed.should_notify : true,
        urgency,
        summary: String(parsed.summary ?? "").trim(),
        reason: String(parsed.reason ?? "AI 研判完成").trim(),
      };
    } catch (err) {
      // Fail-open: never silently drop an important message on LLM timeout/error
      const label = err instanceof Error ? err.message.slice(0, 60) : "Error";
      return {
        shouldNotify: true,
        urgency: "normal",
        summary: "",
        reason: `AI 调用异常已降级放行（${label}）`,
      };
    }
  }

  async testConnection(override?: {
    provider?: AIConfig["provider"];
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    reasoningEffort?: AIConfig["reasoningEffort"];
    cliBin?: string;
    timeoutSeconds?: number;
  }): Promise<{
    ok: boolean;
    provider?: string;
    model?: string;
    reasoningEffort?: AIConfig["reasoningEffort"];
    reply?: string;
    error?: string;
  }> {
    const baseCfg = this.getConfig();
    const overrideBase = override?.baseUrl?.trim() || "";
    const baseChangedOrigin =
      Boolean(overrideBase) && Boolean(baseCfg.baseUrl) && !originsMatch(overrideBase, baseCfg.baseUrl);
    const resolvedApiKey =
      override?.apiKey?.trim() || (baseChangedOrigin ? "" : baseCfg.apiKey);

    const cfg: AIConfig = {
      ...baseCfg,
      ...(override?.provider ? { provider: override.provider } : {}),
      ...(overrideBase ? { baseUrl: overrideBase } : {}),
      apiKey: resolvedApiKey,
      ...(override?.model !== undefined ? { model: override.model.trim() } : {}),
      ...(override?.reasoningEffort ? { reasoningEffort: override.reasoningEffort } : {}),
      ...(override?.cliBin !== undefined ? { cliBin: override.cliBin.trim() } : {}),
      ...(override?.timeoutSeconds && override.timeoutSeconds >= 3
        ? { timeoutSeconds: override.timeoutSeconds }
        : {}),
    };
    if (cfg.provider === "openai" && (!cfg.apiKey || !cfg.baseUrl || !cfg.model)) {
      return {
        ok: false,
        error: baseChangedOrigin
          ? "更换了新的 Base URL 域名，为防密钥外泄请显式填写该接口对应的 API Key"
          : "请先填写 Base URL、API Key 与模型名称",
      };
    }

    try {
      const reply = await this.completeText(
        {
          userPrompt: "请只回复两个字母：OK",
        },
        cfg,
      );
      return {
        ok: true,
        provider: cfg.provider,
        model: cfg.model || "(本地默认模型)",
        reasoningEffort: cfg.reasoningEffort,
        reply,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async draftFeishuReply(input: {
    chatName: string;
    chatType: CopilotChatType;
    senderName: string;
    messageText: string;
    recentContext?: Array<{ senderName: string; text: string; isSelf?: boolean }>;
    urgentKeywords?: string[];
    customSystemPrompt?: string;
    extraInstruction?: string;
    rewriteStyle?: CopilotRewriteStyle;
    mentionHint?: string;
    memoryContext?: string;
    calendarContext?: string;
    enableEmojiReactions?: boolean;
  }): Promise<CopilotDraftResult> {
    const allowReactions = input.enableEmojiReactions !== false;
    const heuristicReaction = allowReactions ? inferHeuristicReaction(input.messageText) : "";
    const preview = input.messageText.replace(/\s+/g, " ").trim();
    const fallbackUrgency: Urgency = (input.urgentKeywords ?? []).some(
      (kw) => kw.trim() && preview.includes(kw.trim()),
    )
      ? "high"
      : input.chatType === "p2p"
        ? "normal"
        : "low";

    const fallbackSummary =
      preview.length > 56 ? `${preview.slice(0, 56)}…` : preview || "（非文本消息）";
    const styleMeta = input.rewriteStyle ? REWRITE_STYLE_PROMPTS[input.rewriteStyle] : null;
    const fallbackReply = styleMeta
      ? input.chatType === "p2p"
        ? styleMeta.fallbackP2P
        : styleMeta.fallbackGroup
      : input.chatType === "p2p"
        ? "收到，我先看一下，稍后回复你。"
        : "收到，我这边跟进一下。";

    if (!this.isReady()) {
      return {
        shouldNotify: true,
        urgency: fallbackUrgency,
        summary: fallbackSummary,
        suggestedReply: fallbackReply,
        suggestedReaction: heuristicReaction,
        reason: styleMeta
          ? `已按「${styleMeta.label}」风格切换模板草稿（开启 AI 后将由大模型动态改写）`
          : "AI 未启用，已生成默认模板草稿（可编辑后确认发送）",
      };
    }

    const contextLines = (input.recentContext ?? [])
      .slice(-6)
      .map((m) => `- ${m.isSelf ? "我" : m.senderName || "对方"}: ${m.text}`)
      .join("\n");

    const combinedInstruction = [styleMeta?.instruction ?? "", input.extraInstruction?.trim() ?? ""]
      .filter(Boolean)
      .join("\n");

    const userPrompt =
      `会话类型: ${input.chatType === "p2p" ? "单聊(P2P)" : "群聊"}\n` +
      `会话名称: ${input.chatName || "(未命名会话)"}\n` +
      `发送人: ${input.senderName || "未知发送人"}\n` +
      (input.mentionHint ? `提醒标记: ${input.mentionHint}\n` : "") +
      (input.calendarContext ? `\n${input.calendarContext}\n\n` : "") +
      (input.memoryContext ? `\n${input.memoryContext}\n\n` : "") +
      (contextLines ? `最近上下文:\n${contextLines}\n` : "") +
      `最新未读消息:\n${input.messageText}\n` +
      (combinedInstruction ? `\n用户改写要求: ${combinedInstruction}\n` : "");

    try {
      const baseSystemPrompt = input.customSystemPrompt?.trim() || DEFAULT_COPILOT_SYSTEM_PROMPT;
      const effectiveSystemPrompt =
        allowReactions && !baseSystemPrompt.includes("suggested_reaction")
          ? `${baseSystemPrompt}${REACTION_PROMPT_EXTENSION}`
          : baseSystemPrompt;

      const content = await this.completeText({
        systemPrompt: effectiveSystemPrompt,
        userPrompt,
        temperature: 0.3,
      });
      const parsed = extractJsonObject(content);

      const rawUrgency = parsed.urgency;
      const urgency: Urgency =
        rawUrgency === "high" || rawUrgency === "normal" || rawUrgency === "low"
          ? rawUrgency
          : fallbackUrgency;

      const aiReaction = allowReactions
        ? normalizeFeishuEmojiType(parsed.suggested_reaction ?? parsed.suggestedReaction)
        : "";

      return {
        shouldNotify:
          typeof parsed.should_notify === "boolean" ? parsed.should_notify : true,
        urgency,
        summary: String(parsed.summary ?? "").trim() || fallbackSummary,
        suggestedReply: String(parsed.suggested_reply ?? "").trim() || fallbackReply,
        suggestedReaction: aiReaction,
        reason: String(parsed.reason ?? "AI 副驾研判完成").trim(),
      };
    } catch (err) {
      const label = err instanceof Error ? err.message.slice(0, 60) : "Error";
      return {
        shouldNotify: true,
        urgency: fallbackUrgency,
        summary: fallbackSummary,
        suggestedReply: fallbackReply,
        suggestedReaction: heuristicReaction,
        reason: `AI 草稿生成异常已降级为默认模板（${label}）`,
      };
    }
  }

  async extractMemoriesFromConversation(input: {
    chatName: string;
    chatType: CopilotChatType;
    contactName: string;
    incomingText: string;
    userReply?: string;
  }): Promise<
    Array<{
      category: MemoryCategory;
      title: string;
      content: string;
      dueText: string;
      importance: Urgency;
      tags: string[];
    }>
  > {
    if (!this.isReady()) return [];

    const systemPrompt =
      "你是个人数字记忆提炼助手。请从下面的飞书工作对话中，仅提取真正值得长期记住的「我的承诺/待办任务(commitment)」「重要项目事实(fact)」「沟通/个人偏好(preference)」。\n" +
      "普通寒暄、收到/好的、无后续动作的闲聊请返回空数组 items: []，宁缺毋滥。\n" +
      "严格返回 JSON（不要包含 Markdown 代码块）：\n" +
      '{"items":[{"category":"commitment"|"fact"|"preference","title":"不超过36字的简洁中文标题","content":"补充上下文要点","due_text":"截止时间原文如明早10点前，没有则为空字符串","importance":"high"|"normal"|"low","tags":["标签1"]}]}';

    const userPrompt =
      `会话：${input.chatType === "p2p" ? "单聊" : `群聊 ${input.chatName}`}（联系人：${input.contactName}）\n` +
      `对方消息：\n${input.incomingText.slice(0, 600)}\n` +
      (input.userReply ? `\n我实际发出的回复：\n${input.userReply.slice(0, 400)}\n` : "");

    try {
      const raw = await this.completeText({
        systemPrompt,
        userPrompt,
        temperature: 0.1,
      });
      const parsed = extractJsonObject(raw);
      const list = Array.isArray(parsed.items) ? parsed.items : [];
      const results: Array<{
        category: MemoryCategory;
        title: string;
        content: string;
        dueText: string;
        importance: Urgency;
        tags: string[];
      }> = [];

      for (const entry of list.slice(0, 3)) {
        if (!entry || typeof entry !== "object") continue;
        const item = entry as Record<string, unknown>;
        const title = String(item.title ?? "").trim();
        if (!title) continue;
        const rawCat = String(item.category ?? "fact");
        const category: MemoryCategory =
          rawCat === "commitment" ||
          rawCat === "fact" ||
          rawCat === "preference" ||
          rawCat === "contact_note"
            ? rawCat
            : "fact";
        const rawImp = String(item.importance ?? "normal");
        const importance: Urgency =
          rawImp === "high" || rawImp === "normal" || rawImp === "low" ? rawImp : "normal";
        const tags = Array.isArray(item.tags)
          ? item.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 4)
          : [];
        results.push({
          category,
          title: title.slice(0, 80),
          content: String(item.content ?? "").trim().slice(0, 400),
          dueText: String(item.due_text ?? "").trim().slice(0, 40),
          importance,
          tags,
        });
      }
      return results;
    } catch (err) {
      // Throw so MemoryCore can distinguish AI failure (triggering heuristic fallback) from empty extraction []
      throw err instanceof Error ? err : new Error(String(err));
    }
  }
}
