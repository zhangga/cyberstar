import type { AIConfig, AITriageResult, NotificationEvent, Urgency } from "../../shared/schemas.js";

function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fence = trimmed.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
  const candidate = fence ? fence[1] : trimmed.match(/\{[\s\S]*\}/)?.[0] ?? trimmed;
  return JSON.parse(candidate) as Record<string, unknown>;
}

export class AITriageClient {
  constructor(private readonly getConfig: () => AIConfig) {}

  isReady(): boolean {
    const cfg = this.getConfig();
    return Boolean(cfg.enabled && cfg.apiKey && cfg.baseUrl && cfg.model);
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

    const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutSeconds * 1000);

    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0.1,
          messages: [
            { role: "system", content: cfg.systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
        signal: controller.signal,
      });

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }

      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data.choices?.[0]?.message?.content ?? "";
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
      // Fail-open: never silently drop an important WeChat message on LLM timeout/error
      const label = err instanceof Error ? err.name : "Error";
      return {
        shouldNotify: true,
        urgency: "normal",
        summary: "",
        reason: `AI 调用异常已降级放行（${label}）`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async testConnection(): Promise<{ ok: boolean; model?: string; reply?: string; error?: string }> {
    const cfg = this.getConfig();
    if (!cfg.apiKey || !cfg.baseUrl || !cfg.model) {
      return { ok: false, error: "请先填写 Base URL、API Key 与模型名称" };
    }

    const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutSeconds * 1000);

    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: 32,
          messages: [{ role: "user", content: "请回复 OK" }],
        }),
        signal: controller.signal,
      });

      if (!resp.ok) {
        const txt = await resp.text();
        return { ok: false, error: `HTTP ${resp.status}: ${txt.slice(0, 200)}` };
      }

      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const reply = (data.choices?.[0]?.message?.content ?? "").trim();
      return { ok: true, model: cfg.model, reply };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  }
}
