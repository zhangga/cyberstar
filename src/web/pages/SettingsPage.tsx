import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  CheckCircle2,
  Download,
  ListFilter,
  Lock,
  Search,
  Send,
  Sparkles,
  Upload,
  Users,
} from "lucide-react";
import type {
  AIProvider,
  CyberStarBackupPayload,
  FeishuDomain,
  OverviewResponse,
  ReasoningEffort,
  ReceiveIdType,
  SafeAppConfig,
  UiMode,
} from "../../shared/schemas.js";
import { api } from "../lib/api";
import { Switch } from "../components/Badge";
import { ConfirmDialog } from "../components/ConfirmDialog";

const AI_PRESETS = [
  { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { label: "火山方舟 / 豆包", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-1-5-lite-32k-250115" },
  { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { label: "本地 Ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b" },
];

export function SettingsPage({
  config,
  overview,
  onReload,
  onToast,
}: {
  config: SafeAppConfig | null;
  overview?: OverviewResponse | null;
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
  const [aiProvider, setAiProvider] = useState<AIProvider>("openai");
  const [aiEnabled, setAiEnabled] = useState(false);
  const [aiBaseUrl, setAiBaseUrl] = useState("");
  const [aiApiKey, setAiApiKey] = useState("");
  const [aiModel, setAiModel] = useState("");
  const [aiReasoningEffort, setAiReasoningEffort] = useState<ReasoningEffort>("default");
  const [aiCliBin, setAiCliBin] = useState("");
  const [aiTimeout, setAiTimeout] = useState(30);
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiModels, setAiModels] = useState<string[]>([]);

  const [busy, setBusy] = useState<string | null>(null);
  const [restoreMode, setRestoreMode] = useState<"merge" | "replace">("merge");
  const [pendingBackup, setPendingBackup] = useState<CyberStarBackupPayload | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uiMode: UiMode = config?.ui?.mode ?? "developer";

  async function handleSwitchUiMode(nextMode: UiMode) {
    if (nextMode === uiMode) return;
    setBusy("ui-mode");
    try {
      await api.updateConfig({ ui: { mode: nextMode } });
      await onReload();
      onToast(
        nextMode === "standard"
          ? "已切换为「通用办公模式」（隐藏代码开发功能）"
          : "已切换为「研发工程师模式」（开启 /ai 代码助手与本地工程）",
        "ok",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleExportBackup() {
    setBusy("backup-export");
    try {
      const data = await api.exportBackup();
      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `cyberstar-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onToast(
        `已导出备份（${data.memories.length} 条记忆 / ${data.contactProfiles.length} 个联系人画像 / ${data.replySamples.length} 条回复样本，不含密钥）`,
        "ok",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handlePickBackupFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Partial<CyberStarBackupPayload>;
      if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== 1) {
        onToast("无法识别的备份文件（需要 CyberStar v1 备份 JSON）", "err");
        return;
      }
      setPendingBackup(parsed as CyberStarBackupPayload);
    } catch {
      onToast("备份文件不是有效的 JSON 格式", "err");
    }
  }

  async function handleConfirmRestore() {
    if (!pendingBackup) return;
    setBusy("backup-restore");
    try {
      const res = await api.restoreBackup({
        backup: pendingBackup,
        mode: restoreMode,
        restoreConfig: true,
      });
      setPendingBackup(null);
      await onReload();
      onToast(
        `恢复完成（${res.mode === "replace" ? "覆盖" : "合并"}）：导入 ${res.importedMemories} 条记忆、${res.importedContacts} 个联系人、${res.importedSamples} 条样本`,
        "ok",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => {
    if (!config) return;
    setDomain(config.feishu.domain);
    setAppId(config.feishu.appId);
    setAppSecret("");
    setReceiveIdType(config.feishu.receiveIdType);
    setReceiveId(config.feishu.receiveId);

    setAiProvider(config.ai.provider);
    setAiEnabled(config.ai.enabled);
    setAiBaseUrl(config.ai.baseUrl);
    setAiApiKey("");
    setAiModel(config.ai.model);
    setAiReasoningEffort(config.ai.reasoningEffort ?? "default");
    setAiCliBin(config.ai.cliBin);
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
        provider: aiProvider,
        enabled: aiEnabled,
        baseUrl: aiBaseUrl.trim(),
        model: aiModel.trim(),
        reasoningEffort: aiReasoningEffort,
        cliBin: aiCliBin.trim(),
        timeoutSeconds: Number(aiTimeout) || 30,
        systemPrompt: aiPrompt.trim(),
      };
      if (aiApiKey.trim()) aiPatch.apiKey = aiApiKey.trim();
      await api.updateConfig({ ai: aiPatch });
      setAiApiKey("");
      onToast("AI 配置已保存", "ok");
      await onReload();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleFetchModels() {
    setBusy("ai-models");
    try {
      const res = await api.listAiModels({
        provider: aiProvider,
        baseUrl: aiBaseUrl.trim() || undefined,
        apiKey: aiApiKey.trim() || undefined,
      });
      if (res.ok && res.models.length > 0) {
        setAiModels(res.models);
        onToast(`已拉取 ${res.models.length} 个可用模型`, "ok");
      } else {
        onToast(res.error || "未获取到模型列表", "err");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleTestAi() {
    setBusy("ai-test");
    try {
      const res = await api.testAi({
        provider: aiProvider,
        baseUrl: aiBaseUrl.trim() || undefined,
        apiKey: aiApiKey.trim() || undefined,
        model: aiModel.trim(),
        reasoningEffort: aiReasoningEffort,
        cliBin: aiCliBin.trim(),
        timeoutSeconds: aiTimeout,
      });
      if (res.ok) {
        const effortTag =
          res.reasoningEffort && res.reasoningEffort !== "default"
            ? ` · effort=${res.reasoningEffort}`
            : "";
        onToast(`AI 连通正常（${res.model}${effortTag}）：${res.reply}`, "ok");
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
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-zinc-100 px-2.5 py-1.5 text-xs font-medium hover:bg-zinc-200 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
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
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-zinc-100 px-2.5 py-1.5 text-xs font-medium hover:bg-zinc-200 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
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
          <h2 className="text-base font-semibold">AI 研判与飞书副驾大脑</h2>
        </div>
        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
          支持任意 OpenAI 兼容接口（自动兼容 Chat Completions 与 Responses 双协议），也支持免 API Key 直接调用本机 Gemini (agy) 或 Codex CLI 订阅；异常时自动降级，绝不漏消息。
        </p>

        <form onSubmit={saveAi} className="mt-4 space-y-4">
          <div className="flex items-center justify-between gap-4 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
            <div>
              <div className="text-sm font-medium">启用 AI 智能分级、摘要与草稿改写</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                同时服务于「微信通知智能过滤」与「飞书 AI 副驾草稿起草 / 快捷风格改写」。
              </div>
            </div>
            <Switch checked={aiEnabled} onChange={setAiEnabled} />
          </div>

          <div className="grid gap-3 md:grid-cols-4">
            <div className="md:col-span-2">
              <label className="mb-1 block text-xs font-medium">AI 后端来源</label>
              <select
                value={aiProvider}
                onChange={(e) => {
                  const next = e.target.value as AIProvider;
                  setAiProvider(next);
                  if (next === "agy_cli") {
                    setAiModel("gemini-4-hydrogen-low");
                    setAiReasoningEffort("low");
                    if (aiTimeout < 30) setAiTimeout(45);
                  } else if (next === "codex_cli") {
                    setAiModel("");
                    setAiReasoningEffort("low");
                    if (aiTimeout < 30) setAiTimeout(45);
                  } else if (!aiBaseUrl) {
                    setAiBaseUrl("https://api.openai.com/v1");
                  }
                }}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              >
                <option value="openai">OpenAI 兼容 API（支持自定义中转，最快 ~1s）</option>
                <option value="agy_cli">本地 Gemini / Antigravity 订阅（agy CLI，免 API Key）</option>
                <option value="codex_cli">本地 Codex 订阅（codex exec，免 API Key）</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">推理强度</label>
              <select
                value={aiReasoningEffort}
                onChange={(e) => setAiReasoningEffort(e.target.value as ReasoningEffort)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              >
                <option value="default">默认（不传参）</option>
                <option value="none">关闭（none）</option>
                <option value="minimal">极低（minimal）</option>
                <option value="low">低（low · 推荐副驾）</option>
                <option value="medium">中（medium）</option>
                <option value="high">高（high）</option>
                <option value="xhigh">极高（xhigh）</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">超时（秒）</label>
              <input
                type="number"
                min={3}
                max={180}
                value={aiTimeout}
                onChange={(e) => setAiTimeout(Number(e.target.value))}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>

          {aiProvider === "openai" ? (
            <>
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
                  <p className="mt-1 text-[11px] text-zinc-400">
                    按填写地址原样拼接 /models、/chat/completions 或 /responses，多数服务需包含 /v1
                  </p>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium">模型名称</label>
                  <div className="flex gap-1.5">
                    <input
                      value={aiModel}
                      onChange={(e) => setAiModel(e.target.value)}
                      placeholder="gpt-4o-mini / gemini-2.5-flash"
                      className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
                    />
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void handleFetchModels()}
                      title="拉取可用模型列表"
                      className="inline-flex shrink-0 items-center rounded-lg border border-zinc-200 bg-zinc-100 px-2.5 text-xs hover:bg-zinc-200 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700"
                    >
                      <ListFilter className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              {aiModels.length > 0 && (
                <div>
                  <label className="mb-1 block text-xs text-zinc-500">
                    从已拉取的可用模型中选择（共 {aiModels.length} 个）：
                  </label>
                  <select
                    value={aiModels.includes(aiModel) ? aiModel : ""}
                    onChange={(e) => {
                      if (e.target.value) setAiModel(e.target.value);
                    }}
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  >
                    <option value="">选择一个模型...</option>
                    {aiModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="mb-1 block text-xs font-medium">API Key</label>
                <input
                  type="password"
                  value={aiApiKey}
                  onChange={(e) => setAiApiKey(e.target.value)}
                  placeholder={
                    config?.ai.hasApiKey
                      ? `已保存（${config.ai.apiKeyPreview}），留空不变`
                      : "粘贴 OpenAI 兼容 API Key"
                  }
                  autoComplete="new-password"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
            </>
          ) : (
            <div className="grid gap-3 rounded-lg border border-emerald-200 bg-emerald-50/50 p-3 md:grid-cols-2 dark:border-emerald-500/30 dark:bg-emerald-500/10">
              <div>
                <label className="mb-1 block text-xs font-medium">
                  模型名称（留空使用本地订阅默认模型）
                </label>
                <input
                  value={aiModel}
                  onChange={(e) => setAiModel(e.target.value)}
                  placeholder={
                    aiProvider === "agy_cli"
                      ? "如 gemini-4-hydrogen-low 或留空"
                      : "留空使用 Codex config.toml 默认模型"
                  }
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">
                  可选 CLI 路径覆盖（留空自动查找 {aiProvider === "agy_cli" ? "agy" : "codex"}）
                </label>
                <input
                  value={aiCliBin}
                  onChange={(e) => setAiCliBin(e.target.value)}
                  placeholder={aiProvider === "agy_cli" ? "agy" : "codex"}
                  className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div className="md:col-span-2 text-[11px] text-emerald-700 dark:text-emerald-300">
                ✅ 免填 API Key：直接复用本机已登录的{" "}
                {aiProvider === "agy_cli"
                  ? "Antigravity / Gemini 订阅（无头低推理耗时 ~5-9s）"
                  : "Codex CLI 订阅（ephemeral 只读模式，不污染会话列表）"}
                ；点击「保存 AI 配置」后再点「测试 AI 连通」即可验证。
              </div>
            </div>
          )}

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

      {/* Product Mode, Secret Encryption Status & Data Backup/Restore */}
      <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">使用模式、凭证安全与数据迁移</h2>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              按身份切换清爽界面；一键导出/导入你的数字记忆、联系人画像与回复样本（自动剔除密钥，换机迁移更安全）。
            </p>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${
              overview?.secretEncryptionActive
                ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300"
                : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
            }`}
          >
            <Lock className="h-3.5 w-3.5" />
            {overview?.secretEncryptionActive
              ? `OS 硬件级凭证加密已启用 (${overview.secretEncryptionBackend || "safeStorage"})`
              : "CLI 纯节点模式（安装桌面版自动启用 DPAPI / Keychain 加密）"}
          </span>
        </div>

        <div className="mt-4 grid gap-4 md:grid-cols-2">
          {/* UI Mode Switch */}
          <div className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-4 dark:border-zinc-800 dark:bg-zinc-950/60">
            <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">界面使用模式</div>
            <p className="mt-1 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              「通用办公模式」隐藏 /ai 代码助手与本地代码仓库，适合非研发岗位日常办公；「研发工程师模式」保留全部代码排查与自动修复能力。
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleSwitchUiMode("standard")}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                  uiMode === "standard"
                    ? "bg-blue-600 text-white"
                    : "border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                }`}
              >
                通用办公模式（清爽）
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleSwitchUiMode("developer")}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                  uiMode === "developer"
                    ? "bg-blue-600 text-white"
                    : "border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                }`}
              >
                研发工程师模式（全功能）
              </button>
            </div>
          </div>

          {/* Backup & Restore */}
          <div className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-4 dark:border-zinc-800 dark:bg-zinc-950/60">
            <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
              数字记忆与配置备份 / 恢复
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              导出的 JSON 包含记忆、联系人画像、风格样本与规则配置，<strong>不含</strong>飞书密钥、AI API Key 或 OAuth Token；导入恢复时不会覆盖当前机器已保存的密钥。
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleExportBackup()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                {busy === "backup-export" ? "导出中..." : "导出备份 (.json)"}
              </button>
              <select
                value={restoreMode}
                onChange={(e) => setRestoreMode(e.target.value as "merge" | "replace")}
                aria-label="备份导入模式"
                className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-900"
              >
                <option value="merge">导入策略：合并去重（推荐）</option>
                <option value="replace">导入策略：清空后覆盖</option>
              </select>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                <Upload className="h-3.5 w-3.5" />
                导入备份恢复
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={(e) => void handlePickBackupFile(e)}
                className="hidden"
              />
            </div>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={pendingBackup !== null}
        danger={restoreMode === "replace"}
        title={restoreMode === "replace" ? "确认覆盖恢复备份？" : "确认合并导入备份？"}
        description={
          pendingBackup
            ? `备份时间：${pendingBackup.exportedAt || "未知"}\n包含：${pendingBackup.memories?.length ?? 0} 条记忆、${pendingBackup.contactProfiles?.length ?? 0} 个联系人画像、${pendingBackup.replySamples?.length ?? 0} 条风格样本。\n${
                restoreMode === "replace"
                  ? "⚠️ 覆盖模式将先清空本机现有记忆、联系人与样本，再导入备份（本机已保存的密钥不受影响）。"
                  : "合并模式将保留本机现有数据并自动去重，同时恢复规则与非密钥配置。"
              }`
            : ""
        }
        confirmLabel={restoreMode === "replace" ? "确认覆盖恢复" : "确认合并导入"}
        busy={busy === "backup-restore"}
        onCancel={() => setPendingBackup(null)}
        onConfirm={() => void handleConfirmRestore()}
      />
    </div>
  );
}
