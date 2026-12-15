import { useEffect, useState, type FormEvent } from "react";
import { CheckCircle2, Search, Send, Sparkles, Users } from "lucide-react";
import type { FeishuDomain, ReceiveIdType, SafeAppConfig } from "../../shared/schemas.js";
import { api } from "../lib/api";
import { Switch } from "../components/Badge";

const AI_PRESETS = [
  { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { label: "火山方舟 / 豆包", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-1-5-lite-32k-250115" },
  { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { label: "本地 Ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b" },
];

export function SettingsPage({
  config,
  onReload,
  onToast,
}: {
  config: SafeAppConfig | null;
  onReload: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  // Feishu form
  const [domain, setDomain] = useState<FeishuDomain>("feishu");
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [receiveIdType, setReceiveIdType] = useState<ReceiveIdType>("open_id");
  const [receiveId, setReceiveId] = useState("");

  // Discovery helpers
  const [lookupEmail, setLookupEmail] = useState("");
  const [lookupMobile, setLookupMobile] = useState("");
  const [chats, setChats] = useState<Array<{ chatId: string; name: string }>>([]);

  // AI form
  const [aiEnabled, setAiEnabled] = useState(false);
  const [aiBaseUrl, setAiBaseUrl] = useState("");
  const [aiApiKey, setAiApiKey] = useState("");
  const [aiModel, setAiModel] = useState("");
  const [aiTimeout, setAiTimeout] = useState(15);
  const [aiPrompt, setAiPrompt] = useState("");

  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!config) return;
    setDomain(config.feishu.domain);
    setAppId(config.feishu.appId);
    setAppSecret("");
    setReceiveIdType(config.feishu.receiveIdType);
    setReceiveId(config.feishu.receiveId);

    setAiEnabled(config.ai.enabled);
    setAiBaseUrl(config.ai.baseUrl);
    setAiApiKey("");
    setAiModel(config.ai.model);
    setAiTimeout(config.ai.timeoutSeconds);
    setAiPrompt(config.ai.systemPrompt);
  }, [config]);

  async function saveFeishu(e: FormEvent) {
    e.preventDefault();
    setBusy("fs-save");
    try {
      const feishuPatch: Record<string, unknown> = {
        domain,
        appId: appId.trim(),
        receiveIdType,
        receiveId: receiveId.trim(),
      };
      if (appSecret.trim()) feishuPatch.appSecret = appSecret.trim();
      await api.updateConfig({ feishu: feishuPatch });
      setAppSecret("");
      onToast("飞书自建应用配置已保存", "ok");
      await onReload();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleVerifyFeishu() {
    setBusy("fs-verify");
    try {
      const res = await api.verifyFeishu();
      if (res.ok) {
        onToast(`凭证验证通过：${res.botName ?? "飞书机器人"}`, "ok");
      } else {
        onToast(res.error ?? "凭证验证失败", "err");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleTestFeishu() {
    setBusy("fs-test");
    try {
      const res = await api.testFeishu();
      if (res.ok) {
        onToast(`测试卡片已发送（messageId: ${res.messageId}）`, "ok");
      } else {
        onToast(res.error ?? "发送测试卡片失败", "err");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleLookupUser() {
    setBusy("fs-lookup");
    try {
      const res = await api.lookupFeishuUser({ email: lookupEmail, mobile: lookupMobile });
      if (res.ok && res.openId) {
        setReceiveIdType("open_id");
        setReceiveId(res.openId);
        onToast(`已查到 open_id: ${res.openId}（请记得点击保存）`, "ok");
      } else {
        onToast(res.error ?? "未查询到用户", "err");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleLoadChats() {
    setBusy("fs-chats");
    try {
      const res = await api.listFeishuChats();
      if (!res.ok) {
        onToast(res.error ?? "拉取群聊失败", "err");
      } else if (!res.chats.length) {
        onToast("机器人当前尚未加入任何群聊", "err");
      } else {
        setChats(res.chats);
        onToast(`拉取到 ${res.chats.length} 个群聊`, "ok");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function saveAi(e: FormEvent) {
    e.preventDefault();
    setBusy("ai-save");
    try {
      const aiPatch: Record<string, unknown> = {
        enabled: aiEnabled,
        baseUrl: aiBaseUrl.trim(),
        model: aiModel.trim(),
        timeoutSeconds: Number(aiTimeout) || 15,
        systemPrompt: aiPrompt.trim(),
      };
      if (aiApiKey.trim()) aiPatch.apiKey = aiApiKey.trim();
      await api.updateConfig({ ai: aiPatch });
      setAiApiKey("");
      onToast("AI 研判配置已保存", "ok");
      await onReload();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleTestAi() {
    setBusy("ai-test");
    try {
      const res = await api.testAi();
      if (res.ok) {
        onToast(`AI 连通正常（${res.model}）：${res.reply}`, "ok");
      } else {
        onToast(`AI 连通失败：${res.error}`, "err");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">飞书与 AI 配置</h1>
        <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
          统一接入飞书开放平台官方 Node SDK；密钥仅保存于本地 SQLite，界面始终脱敏。
        </p>
      </div>

      {/* Feishu Card */}
      <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="text-base font-semibold">飞书开放平台自建应用</h2>
        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
          一期使用 App ID / App Secret 推送交互卡片，二期将直接复用该凭证开启 WebSocket 长连接回调。
        </p>

        <form onSubmit={saveFeishu} className="mt-4 space-y-4">
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs font-medium">平台版本</label>
              <select
                value={domain}
                onChange={(e) => setDomain(e.target.value as FeishuDomain)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              >
                <option value="feishu">飞书国内版（open.feishu.cn）</option>
                <option value="lark">Lark 国际版（open.larksuite.com）</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">App ID</label>
              <input
                type="text"
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
                placeholder="cli_xxxxxxxxxxxxxxxx"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">App Secret</label>
              <input
                type="password"
                value={appSecret}
                onChange={(e) => setAppSecret(e.target.value)}
                placeholder={
                  config?.feishu.hasAppSecret
                    ? `已保存（${config.feishu.appSecretPreview}），留空不变`
                    : "粘贴 App Secret"
                }
                autoComplete="new-password"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs font-medium">接收目标类型</label>
              <select
                value={receiveIdType}
                onChange={(e) => setReceiveIdType(e.target.value as ReceiveIdType)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              >
                <option value="open_id">个人 open_id（私聊提醒）</option>
                <option value="chat_id">群聊 chat_id（单人/专用群）</option>
                <option value="user_id">企业内 user_id</option>
                <option value="email">企业邮箱 email</option>
              </select>
            </div>
            <div className="md:col-span-2">
              <label className="mb-1 block text-xs font-medium">接收目标 ID</label>
              <input
                type="text"
                value={receiveId}
                onChange={(e) => setReceiveId(e.target.value)}
                placeholder="ou_xxx 或 oc_xxx"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-2.5">
            <button
              type="submit"
              disabled={busy !== null}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              保存飞书配置
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleVerifyFeishu()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-2 text-sm font-medium hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
            >
              <CheckCircle2 className="h-4 w-4" />
              验证应用凭证
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleTestFeishu()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-2 text-sm font-medium hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
            >
              <Send className="h-4 w-4" />
              发送测试卡片
            </button>
          </div>
        </form>

        {/* Helpers */}
        <div className="mt-5 rounded-lg bg-zinc-50 p-4 dark:bg-zinc-950">
          <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
            快捷获取接收 ID（先保存 App ID 与 App Secret）
          </div>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <div className="rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="mb-2 text-xs text-zinc-500">
                方式 A：按邮箱或手机号查个人 <code>open_id</code>
              </div>
              <div className="flex gap-2">
                <input
                  value={lookupEmail}
                  onChange={(e) => setLookupEmail(e.target.value)}
                  placeholder="飞书邮箱"
                  className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
                <input
                  value={lookupMobile}
                  onChange={(e) => setLookupMobile(e.target.value)}
                  placeholder="或手机号"
                  className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleLookupUser()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-zinc-100 px-2.5 py-1.5 text-xs font-medium hover:bg-zinc-200 dark:border-zinc-700 dark:bg-zinc-800"
                >
                  <Search className="h-3.5 w-3.5" />
                  查询
                </button>
              </div>
            </div>

            <div className="rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="mb-2 text-xs text-zinc-500">
                方式 B：拉取机器人已加入的群聊选 <code>chat_id</code>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleLoadChats()}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-zinc-100 px-2.5 py-1.5 text-xs font-medium hover:bg-zinc-200 dark:border-zinc-700 dark:bg-zinc-800"
                >
                  <Users className="h-3.5 w-3.5" />
                  拉取群聊列表
                </button>
                {chats.length > 0 && (
                  <select
                    defaultValue=""
                    onChange={(e) => {
                      if (!e.target.value) return;
                      setReceiveIdType("chat_id");
                      setReceiveId(e.target.value);
                      onToast("已填入 chat_id（请记得点击保存）", "ok");
                    }}
                    className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  >
                    <option value="">选择一个群聊...</option>
                    {chats.map((c) => (
                      <option key={c.chatId} value={c.chatId}>
                        {c.name} ({c.chatId})
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
          </div>
        </div>

        <details className="mt-4 rounded-lg border border-zinc-200 px-4 py-2.5 text-xs dark:border-zinc-800">
          <summary className="cursor-pointer font-semibold">飞书开放平台 4 步极简配置指引</summary>
          <ol className="mt-2.5 list-decimal space-y-1.5 pl-5 text-zinc-600 dark:text-zinc-400">
            <li>在飞书开放平台创建「企业自建应用」，在「应用能力」中开启<strong>机器人</strong>。</li>
            <li>
              在「权限管理」中开通：<code>im:message</code>、<code>im:message:send_as_bot</code>
              （如需按邮箱查 ID 再开 <code>contact:user.id:readonly</code>，如需选群再开{" "}
              <code>im:chat:readonly</code>）。
            </li>
            <li>进入「版本管理与发布」，创建版本并将<strong>可用范围</strong>包含你自己，点击发布。</li>
            <li>复制 <code>App ID</code> / <code>App Secret</code> 填到上方，点击「发送测试卡片」验证。</li>
          </ol>
        </details>
      </div>

      {/* AI Card */}
      <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-blue-600" />
          <h2 className="text-base font-semibold">AI 重要度研判（可选）</h2>
        </div>
        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
          兼容 OpenAI 格式接口；超时或异常时自动降级放行（fail-open），确保不会漏掉重要消息。
        </p>

        <form onSubmit={saveAi} className="mt-4 space-y-4">
          <div className="flex items-center justify-between gap-4 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
            <div>
              <div className="text-sm font-medium">启用 AI 智能过滤与一句话摘要</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                对非白名单普通消息做重要度研判，并可在隐私脱敏模式下生成概括。
              </div>
            </div>
            <Switch checked={aiEnabled} onChange={setAiEnabled} />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-zinc-500">快捷预设：</span>
            {AI_PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => {
                  setAiBaseUrl(p.baseUrl);
                  setAiModel(p.model);
                  onToast(`已填入 ${p.label} 预设`);
                }}
                className="rounded-full border border-zinc-200 bg-zinc-50 px-3 py-1 text-xs font-medium hover:border-blue-500 hover:text-blue-600 dark:border-zinc-700 dark:bg-zinc-800"
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="grid gap-3 md:grid-cols-3">
            <div className="md:col-span-2">
              <label className="mb-1 block text-xs font-medium">API Base URL</label>
              <input
                value={aiBaseUrl}
                onChange={(e) => setAiBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">模型名称</label>
              <input
                value={aiModel}
                onChange={(e) => setAiModel(e.target.value)}
                placeholder="gpt-4o-mini / deepseek-chat"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-3">
            <div className="md:col-span-2">
              <label className="mb-1 block text-xs font-medium">API Key</label>
              <input
                type="password"
                value={aiApiKey}
                onChange={(e) => setAiApiKey(e.target.value)}
                placeholder={
                  config?.ai.hasApiKey
                    ? `已保存（${config.ai.apiKeyPreview}），留空不变`
                    : "粘贴 API Key"
                }
                autoComplete="new-password"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">超时（秒）</label>
              <input
                type="number"
                min={3}
                max={60}
                value={aiTimeout}
                onChange={(e) => setAiTimeout(Number(e.target.value))}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium">研判系统提示词（System Prompt）</label>
            <textarea
              rows={4}
              value={aiPrompt}
              onChange={(e) => setAiPrompt(e.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs leading-relaxed outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>

          <div className="flex flex-wrap gap-2.5">
            <button
              type="submit"
              disabled={busy !== null}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              保存 AI 配置
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleTestAi()}
              className="rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-2 text-sm font-medium hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
            >
              测试 AI 连通
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
