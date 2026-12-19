import { useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  ArrowUpRight, CheckCircle2, Download, HardDrive, ListFilter, LoaderCircle, Lock,
  MessageSquare, Search, Send, SlidersHorizontal, Sparkles, Upload, Users, X,
} from "lucide-react";
import type {
  AIConfig, AIProvider, FeishuConfig, FeishuDomain, OverviewResponse,
  ReasoningEffort, ReceiveIdType, SafeAppConfig, UiMode,
} from "../../shared/schemas.js";
import { parseBackup, preservedConnections, type BackupInput } from "../../shared/backup.js";
import { api } from "../lib/api";
import { focusSetting, searchSettings } from "../lib/settingsSearch";
import { Switch } from "../components/Badge";
import { ConfirmDialog } from "../components/ConfirmDialog";

const AI_PRESETS = [
  { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { label: "火山方舟 / 豆包", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-1-5-lite-32k-250115" },
  { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { label: "本地 Ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b" },
];


const sections = [
  { id: "feishu", label: "飞书接入", icon: MessageSquare },
  { id: "ai", label: "AI 模型", icon: Sparkles },
  { id: "general", label: "通用与备份", icon: SlidersHorizontal },
] as const;
function settingsRoute() {
  const [tab, fieldId] = location.hash.slice(1).split("/");
  return { section: sections.find(s => s.id === tab)?.id ?? "feishu", fieldId };
}

const field = "w-full min-w-0 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 disabled:opacity-65 dark:border-zinc-700 dark:bg-zinc-950";
const label = "mb-1.5 block text-sm font-medium";
const secondary = "inline-flex items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800";
const primary = "inline-flex items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50";
const panel = "min-w-0 rounded-xl border border-zinc-200 bg-white p-4 shadow-xs sm:p-6 dark:border-zinc-800 dark:bg-zinc-900";
const hint = "text-sm leading-relaxed text-zinc-600 dark:text-zinc-400";
const recipientNames: Record<ReceiveIdType, string> = {
  open_id: "个人 open_id", chat_id: "群聊 chat_id", email: "企业邮箱", user_id: "企业 user_id",
};
const recipientHints = { open_id: "ou_xxx", chat_id: "oc_xxx", email: "name@example.com", user_id: "企业内用户 ID" };

function SettingsSearch({ mode, extensions, navigate }: {
  mode: UiMode; extensions: SafeAppConfig["extensions"]; navigate: (target: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const matches = searchSettings(query, mode, false, extensions);
  const open = !!query.trim();
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected, query]);

  function select(target: string) {
    setQuery("");
    navigate(target);
  }
  return (
    <div role="search" className="relative w-full sm:w-80" onBlur={e => {
      if (!e.currentTarget.contains(e.relatedTarget)) setQuery("");
    }}>
      <Search className="pointer-events-none absolute top-3 left-3 h-4 w-4 text-zinc-500" />
      <input aria-label="搜索设置" type="search" role="combobox" autoComplete="off" value={query}
        aria-controls={open ? "setting-options" : undefined} aria-expanded={open} aria-autocomplete="list"
        aria-activedescendant={matches[selected] ? "setting-option-" + selected : undefined}
        className={`${field} pl-9`} placeholder="搜索设置，如免打扰、晨报"
        onChange={e => { setQuery(e.target.value); setSelected(0); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Escape") setQuery("");
          if (!matches.length) return;
          if (e.key === "Enter" && matches[selected]) {
            e.preventDefault();
            if (!e.repeat) select(matches[selected].target);
          }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setSelected((selected + (e.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length);
          }
        }} />
      {open && (
        <div className="absolute z-20 mt-1 max-h-[min(19rem,50dvh)] w-full overflow-auto rounded-xl border border-zinc-200 bg-white p-1 shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
          <div id="setting-options" ref={list} role="listbox" aria-label="设置搜索结果">
            {matches.map(({ title, group, target }, i) => (
              <button key={target} id={"setting-option-" + i} type="button" role="option" tabIndex={-1}
                aria-selected={selected === i} onMouseDown={e => e.preventDefault()} onClick={() => select(target)}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-zinc-50 aria-selected:bg-blue-50 aria-selected:text-blue-700 dark:hover:bg-zinc-800 dark:aria-selected:bg-blue-500/15 dark:aria-selected:text-blue-300">
                <span className="min-w-0">{title}<span className="block truncate text-xs text-zinc-500 dark:text-zinc-400">{group}</span></span>
                <ArrowUpRight className="h-4 w-4 shrink-0 text-zinc-500" />
              </button>
            ))}
          </div>
          {!matches.length && <p role="status" className="px-3 py-2 text-sm">没有匹配的设置，请尝试其他关键词。</p>}
        </div>
      )}
    </div>
  );
}

type Feedback = { ok: boolean; text: string };
function Result({ result }: { result: Feedback | null }) {
  if (!result) return null;
  return (
    <p role={result.ok ? "status" : "alert"} className={`break-words rounded-lg px-3 py-2 text-sm [overflow-wrap:anywhere] ${result.ok
      ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300"
      : "bg-rose-50 text-rose-800 dark:bg-rose-500/10 dark:text-rose-300"}`}>
      {result.text}
    </p>
  );
}

function urlOrigin(input: string) {
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

// Local edits live only in this page's memory. A config reload for one
// section must never reset another section's fields or pending secrets.
function useSection<T extends object>(saved: T | undefined) {
  const [draft, setDraft] = useState<T | null>(null);
  const [result, setResult] = useState<Feedback | null>(null);
  function edit(patch: Partial<T>) {
    if (!saved) return;
    setDraft((previous) => {
      const next = { ...(previous ?? saved), ...patch };
      return (Object.keys(next) as (keyof T)[]).every((k) => next[k] === saved[k]) ? null : next;
    });
    setResult(null);
  }
  function reset() { setDraft(null); setResult(null); }
  function fail(error: unknown) {
    setResult({ ok: false, text: error instanceof Error ? error.message : String(error) });
  }
  return { value: draft ?? saved, dirty: draft !== null, edit, reset, result, setResult, fail };
}

function useFeishuSettings(saved?: FeishuConfig) {
  const form = useSection(saved);
  const [others, setOthers] = useState<Partial<Record<ReceiveIdType, string>>>({});
  const pending = Object.keys(others) as ReceiveIdType[];
  function selectRecipient(type: ReceiveIdType, value?: string) {
    if (!form.value || !saved) return;
    const { receiveIdType: current, receiveId } = form.value;
    const original = (id: ReceiveIdType) => id === saved.receiveIdType ? saved.receiveId : "";
    const drafts = { ...others };
    if (receiveId !== original(current)) drafts[current] = receiveId;
    else delete drafts[current];
    form.edit({ receiveIdType: type, receiveId: value ?? drafts[type] ?? original(type) });
    delete drafts[type];
    setOthers(drafts);
  }
  function reset() { form.reset(); setOthers({}); }
  return { ...form, selectRecipient, pending, reset, finishSave: form.reset, dirty: form.dirty || pending.length > 0 };
}

function connectionNotice(keys: Array<"feishu" | "ai"> = []) {
  if (!keys.length) return "";
  const names = keys.map(k => k === "feishu" ? "飞书" : "AI").join("、");
  return `\n备份的应用或服务地址与本机不一致。为避免误用密钥，保留本机的${names}配置。`;
}

type AIProfile = Omit<AIConfig, "enabled" | "provider" | "systemPrompt">;
const providerNames: Record<AIProvider, string> = {
  openai: "OpenAI 兼容 API", agy_cli: "本地 Antigravity CLI", codex_cli: "本地 Codex CLI",
};

function initialProfile(saved: AIConfig, provider: AIProvider): AIProfile {
  const active = provider === saved.provider;
  const isApi = provider === "openai";
  return {
    baseUrl: saved.baseUrl || (!active && isApi ? "https://api.openai.com/v1" : ""),
    apiKey: "",
    model: active ? saved.model : isApi ? "gpt-4o-mini" : provider === "agy_cli" ? "gemini-4-hydrogen-low" : "",
    reasoningEffort: active ? saved.reasoningEffort : isApi ? "default" : "low",
    cliBin: active ? saved.cliBin : "",
    timeoutSeconds: !active && !isApi && saved.timeoutSeconds < 30 ? 45 : saved.timeoutSeconds,
  };
}

// The server stores one active provider. Keep other edits in memory and
// include them in the navigation guard, even after saving a different one.
function useAISettings(saved?: AIConfig) {
  const common = useSection(saved && {
    provider: saved.provider, enabled: saved.enabled, systemPrompt: saved.systemPrompt,
  });
  const [drafts, setDrafts] = useState<Partial<Record<AIProvider, AIProfile>>>({});
  const provider = common.value?.provider;
  const initial = saved && provider && initialProfile(saved, provider);
  const profile = provider && (drafts[provider] ?? initial);
  const pending = (Object.keys(drafts) as AIProvider[]).filter(key => key !== provider);

  function editProfile(patch: Partial<AIProfile>) {
    if (!provider || !profile || !initial) return;
    const next = { ...profile, ...patch };
    const changed = (Object.keys(initial) as (keyof AIProfile)[]).some(key => next[key] !== initial[key]);
    const updated = { ...drafts };
    if (changed) updated[provider] = next;
    else delete updated[provider];
    setDrafts(updated);
    common.setResult(null);
  }
  function reset() {
    common.reset();
    setDrafts({});
  }
  function finishSave() {
    common.reset();
    const remaining = { ...drafts };
    if (provider) delete remaining[provider];
    setDrafts(remaining);
  }
  return {
    ...common, editProfile, reset, finishSave, pending,
    value: common.value && profile && { ...common.value, ...profile },
    dirty: common.dirty || Object.keys(drafts).length > 0,
  };
}

export function SettingsPage({
  config, overview, onReload, onToast, onNavigate,
}: {
  config: SafeAppConfig | null;
  overview?: OverviewResponse | null;
  onReload: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
  onNavigate?: (target: string) => void;
}) {
  const [route, setRoute] = useState(settingsRoute);
  const { section, fieldId } = route;
  const [disableDevelopment, setDisableDevelopment] = useState(false);
  const [confirmSend, setConfirmSend] = useState(false);
  const [lookupEmail, setLookupEmail] = useState("");
  const [lookupMobile, setLookupMobile] = useState("");
  const [chats, setChats] = useState<Array<{ chatId: string; name: string }>>([]);
  const [aiModels, setAiModels] = useState<string[]>([]);
  const fs = useFeishuSettings(config?.feishu);
  const [secretChanged, setSecretChanged] = useState(false);
  const secretBound = useRef(false);
  const ai = useAISettings(config?.ai);
  const probe = useRef<AbortController | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [restoreMode, setRestoreMode] = useState<"merge" | "replace">("merge");
  const [pendingBackup, setPendingBackup] = useState<BackupInput | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uiMode: UiMode = config?.ui?.mode ?? "developer";

  useEffect(() => {
    function sync() { setRoute(settingsRoute()); }
    window.addEventListener("hashchange", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      probe.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (busy !== "ai-test") return;
    const id = window.setInterval(() => setElapsed(t => t + 1), 1000);
    return () => clearInterval(id);
  }, [busy]);

  const ready = !!config;
  const usingApi = ai.value?.provider === "openai";
  const providerHint = section === "ai" && fieldId && (
    usingApi && fieldId === "cli-bin" ? "选择本地 CLI 来源后可填写 CLI 路径。"
      : !usingApi && ["ai-base", "ai-key", "ai-presets"].includes(fieldId)
        ? "选择 OpenAI 兼容 API 后可查看接口地址、密钥和快捷预设。" : ""
  );
  useEffect(() => {
    if (!ready || !fieldId) return;
    const id = providerHint ? "ai-provider" : fieldId === "model-name" && !usingApi ? "cli-model" : fieldId;
    if (document.getElementById(id)?.closest("[data-settings-fields]")) focusSetting(id);
  }, [route, ready, fieldId, usingApi, providerHint]);

  function navigate(target: string) {
    if (onNavigate) onNavigate(target);
    else if (target.startsWith("/settings#")) {
      if (target === location.pathname + location.hash) setRoute(settingsRoute());
      else location.hash = target.split("#")[1];
    }
  }

  async function refreshAfterWrite(message = "配置已保存") {
    try { await onReload(); }
    catch { throw new Error(message + "，但页面未能刷新。请重新加载后核对。"); }
  }

  async function handleSwitchUiMode(nextMode: UiMode) {
    const pause = nextMode === "standard" && disableDevelopment;
    if (nextMode === uiMode && !pause) return;
    setBusy("ui-mode");
    try {
      await api.updateConfig({
        ui: { mode: nextMode },
        ...(pause ? {
          aiCommand: { enabled: false },
          memory: { autoInvestigateOnDraft: false, injectProjectsIntoDrafts: false },
        } : {}),
      });
      setDisableDevelopment(false);
      await refreshAfterWrite("模式已切换");
      onToast(pause ? "已关闭 /ai 监听、工程自动排查和工程注入" : "已切换界面模式，后台设置保持不变", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleEnterpriseChange(bytedance: boolean) {
    setBusy("enterprise");
    try {
      await api.updateConfig({ extensions: { bytedance } });
      await refreshAfterWrite("企业扩展设置已保存");
      onToast(bytedance ? "已开启企业扩展" : "已关闭企业扩展，原配置和提案已保留", "ok");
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
        `已导出备份（${data.memories.length} 条记忆 / ${data.matters?.length ?? 0} 项托管 / ${data.contactProfiles.length} 个联系人画像 / ${data.replySamples.length} 条回复样本，不含密钥）`,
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
    if (!file || changed) return;
    setBusy("backup-read");
    try {
      setPendingBackup(parseBackup(JSON.parse(await file.text()), restoreMode));
    } catch (err) {
      onToast(err instanceof SyntaxError ? "备份文件不是有效的 JSON 格式" : err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmRestore() {
    if (!pendingBackup || changed) return;
    setBusy("backup-restore");
    try {
      const res = await api.restoreBackup({
        backup: pendingBackup,
        mode: restoreMode,
        restoreConfig: true,
      });
      fs.reset();
      setSecretChanged(false);
      ai.reset();
      setAiModels([]);
      setChats([]);
      setPendingBackup(null);
      await refreshAfterWrite("备份已导入");
      onToast(
        `恢复完成（${res.mode === "replace" ? "覆盖" : "合并"}），已导入 ${res.importedMemories} 条记忆、${res.importedMatters ?? 0} 项托管、${res.importedContacts} 个联系人、${res.importedSamples} 条样本` + connectionNotice(res.preservedConnections),
        "ok",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  if (!config || !fs.value || !ai.value) return <p role="status">正在读取本机配置…</p>;
  const { domain, appId, appSecret, receiveIdType, receiveId } = fs.value;
  const feishu: FeishuConfig = {
    domain, appId: appId.trim(), appSecret: appSecret.trim(), receiveIdType, receiveId: receiveId.trim(),
  };
  const appMatches = domain === config.feishu.domain && feishu.appId === config.feishu.appId;
  const savedSecret = appMatches && config.feishu.hasAppSecret;
  const needsSecret = config.feishu.hasAppSecret && !appMatches;
  const lookupReady = Boolean(savedSecret && !feishu.appSecret);
  const targetName = `${recipientNames[receiveIdType]} · ${feishu.receiveId}`;
  const { provider, enabled, baseUrl, apiKey, model, reasoningEffort, cliBin, timeoutSeconds, systemPrompt } = ai.value;
  const origin = urlOrigin(baseUrl);
  const originChanged = origin !== urlOrigin(config.ai.baseUrl);
  const savedKey = !!origin && config.ai.hasApiKey && !originChanged;
  const savedKeyAtRisk = config.ai.hasApiKey && (originChanged || (!origin && baseUrl !== config.ai.baseUrl));
  const changed = fs.dirty || ai.dirty;
  const dirty = { feishu: fs.dirty, ai: ai.dirty, general: false };
  const locked = busy !== null;

  function changeApplication(patch: Partial<FeishuConfig>) {
    setChats([]);
    // A secret pasted before the first App ID is not bound yet. After the
    // ID is entered, never reuse that secret with another app or platform.
    if (appSecret && (patch.domain || secretBound.current)) {
      setSecretChanged(true);
      fs.edit({ ...patch, appSecret: "" });
    } else fs.edit(patch);
  }

  async function feishuAction(action: "save" | "verify" | "send") {
    if (feishu.appSecret === "__KEEP_EXISTING__") return fs.fail("请输入有效的 App Secret。");
    const needsCredentials = action !== "save" || needsSecret || !!feishu.appSecret;
    if (needsCredentials && (!feishu.appId || (!feishu.appSecret && !savedSecret))) {
      fs.fail("请填写对应应用的 App ID 和 App Secret。切换应用或平台后，需要重新填写密钥。");
      return;
    }
    if (action === "send") {
      if (!feishu.receiveId) return fs.fail("请先填写接收目标，或在下方查询个人或群聊 ID。");
      if (!confirmSend) return setConfirmSend(true);
    }
    setBusy("fs-" + action);
    fs.setResult(null);
    try {
      if (action === "save") {
        await api.updateConfig({ feishu });
        await refreshAfterWrite();
        fs.finishSave();
        setSecretChanged(false);
        const missing = !feishu.appSecret && !savedSecret ? "请补充应用凭证后再次保存。"
          : !feishu.receiveId ? "请补充接收目标后再次保存。" : "";
        fs.setResult({ ok: true, text: "已保存飞书配置。" + missing });
      } else if (action === "verify") {
        const res = await api.verifyFeishu(feishu);
        if (!res.ok) throw new Error(res.error || "凭证验证失败");
        fs.setResult({ ok: true, text: `凭证验证通过 · ${res.botName || "飞书机器人"} · ${new Date().toLocaleTimeString()}` });
      } else {
        const res = await api.testFeishu(feishu);
        if (!res.ok) throw new Error(res.error || "发送失败，请检查机器人权限和接收目标");
        const receipt = res.messageId ? ` · messageId=${res.messageId}` : "";
        fs.setResult({ ok: true, text: `测试卡片已发往 ${targetName} · ${new Date().toLocaleTimeString()}${receipt}` });
      }
    } catch (err) {
      fs.fail(err);
    } finally {
      setConfirmSend(false);
      setBusy(null);
    }
  }

  async function lookup(group: boolean) {
    setBusy("lookup");
    try {
      if (group) {
        const res = await api.listFeishuChats();
        if (!res.ok || !res.chats?.length) throw new Error(res.error || "机器人尚未加入任何群聊");
        setChats(res.chats);
        fs.setResult({ ok: true, text: "请选择要填入的群聊。" });
      } else {
        const res = await api.lookupFeishuUser({ email: lookupEmail.trim(), mobile: lookupMobile.trim() });
        if (!res.ok || !res.openId) throw new Error(res.error || "未找到对应的飞书用户");
        fs.selectRecipient("open_id", res.openId);
        fs.setResult({ ok: true, text: "已填入个人 open_id，请核对后保存。" });
      }
    } catch (err) {
      fs.fail(err);
    } finally {
      setBusy(null);
    }
  }

  function changeUrl(next: string, newModel = model) {
    setAiModels([]);
    ai.editProfile({ baseUrl: next, model: newModel, apiKey: origin && urlOrigin(next) === origin ? apiKey : "" });
  }

  async function aiAction(action: "save" | "test" | "models") {
    const key = apiKey.trim();
    const mustConnect = enabled || action !== "save";
    if (provider === "openai") {
      if (!origin && (mustConnect || baseUrl.trim() || key)) return ai.fail("请填写完整的 HTTP 或 HTTPS 地址，地址中不能包含用户名或密码。");
      if (mustConnect && action !== "models" && !model.trim()) return ai.fail("请填写模型名称，或从可用模型中选择。");
      if (key === "__KEEP_EXISTING__") return ai.fail("请输入有效的 API Key。");
      if (!savedKey && !key && (mustConnect || savedKeyAtRisk)) {
        return ai.fail("请填写此接口的 API Key。切换服务地址后需重新填写密钥。");
      }
    }
    if (!(timeoutSeconds >= 2 && timeoutSeconds <= 180)) return ai.fail("超时时间需介于 2 和 180 秒之间。");
    const connection = provider === "openai"
      ? { provider, baseUrl: baseUrl.trim(), apiKey: key || undefined }
      : { provider, cliBin: cliBin.trim() };
    const request = { ...connection, model: model.trim(), reasoningEffort, timeoutSeconds };
    ai.setResult(null);
    setBusy("ai-" + action);
    try {
      if (action === "save") {
        await api.updateConfig({ ai: { ...request, enabled, systemPrompt: systemPrompt.trim() } });
        await refreshAfterWrite();
        ai.finishSave();
        setAiModels([]);
        ai.setResult({ ok: true, text: enabled ? "已保存并启用 AI 配置。" : "已保存配置，AI 当前关闭。" });
      } else if (action === "models") {
        const res = await api.listAiModels(connection);
        if (!res.ok || !res.models?.length) throw new Error(res.error || "未获取到模型列表");
        setAiModels(res.models);
        ai.setResult({ ok: true, text: `已获取 ${res.models.length} 个模型。` });
      } else {
        setElapsed(0);
        probe.current = new AbortController();
        const res = await api.testAi(request, probe.current.signal);
        if (!res.ok) throw new Error(res.error || "连接失败，请检查 AI 配置并重试。");
        const effort = res.reasoningEffort ? ` · effort=${res.reasoningEffort}` : "";
        ai.setResult({ ok: true, text: `连通测试成功 · ${res.model || "默认模型"}${effort} · ${new Date().toLocaleTimeString()} · ${res.reply || "OK"}` });
      }
    } catch (err) {
      ai.fail(probe.current?.signal.aborted ? "已停止等待，后台请求可能仍在运行。" : err);
    } finally {
      probe.current = null;
      setBusy(null);
    }
  }

  return (
    <div className="space-y-5" data-dirty={changed} data-settings-fields>
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">设置</h1>
          <p className={hint}>管理飞书、AI 模型和这台设备的本地数据。</p>
        </div>
        <SettingsSearch mode={uiMode} extensions={config.extensions} navigate={navigate} />
      </header>

      <nav aria-label="设置分区" className="flex flex-wrap gap-1 border-b border-zinc-200 dark:border-zinc-800">
        {sections.map(({id, label: name, icon: Icon}) => (
          <button type="button" key={id} aria-current={section === id ? "page" : undefined}
            onClick={() => navigate("/settings#" + id)}
            className={`-mb-px flex items-center gap-1.5 border-b-2 px-2 py-3 text-sm font-medium sm:px-4 ${section === id
              ? "border-blue-600 text-blue-600 dark:border-blue-400 dark:text-blue-400"
              : "border-transparent text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"}`}>
            <Icon className="hidden h-4 w-4 sm:block" />{name}
            {dirty[id] && <span title="未保存" className="h-2 w-2 rounded-full bg-amber-500"><span className="sr-only">未保存</span></span>}
          </button>
        ))}
      </nav>

      {section === "feishu" && (
        <section className={panel}>
          <header className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold">飞书自建应用</h2>
            <span className={fs.dirty ? "text-sm text-amber-700 dark:text-amber-300" : hint}>
              {fs.dirty ? "有未保存的修改" : overview?.feishuCanSend ? "凭证和目标已填写" : "待完善"}
            </span>
          </header>
          <p className={hint}>通过机器人接收提醒。凭证验证和测试发送均使用当前填写的内容，不会自动保存。</p>
          {/* The lookup controls below have their own form owner so Enter never saves configuration. */}
          <form id="lookup-person" onSubmit={e => {
            e.preventDefault();
            if (!locked && lookupReady && (lookupEmail.trim() || lookupMobile.trim())) void lookup(false);
          }} />
          <form className="mt-5" onSubmit={e => { e.preventDefault(); void feishuAction("save"); }}>
            <fieldset disabled={locked} className="min-w-0 space-y-4">
              <div className="grid gap-4 md:grid-cols-3">
                <div>
                  <label className={label} htmlFor="platform">平台版本</label>
                  <select className={field} id="platform" value={domain} onChange={e => changeApplication({ domain: e.target.value as FeishuDomain })}>
                    <option value="feishu">飞书国内版（open.feishu.cn）</option>
                    <option value="lark">Lark 国际版（open.larksuite.com）</option>
                  </select>
                </div>
                <div>
                  <label className={label} htmlFor="app-id">App ID</label>
                  <input className={field} id="app-id" value={appId} placeholder="cli_xxxxxxxxxxxxxxxx" required={needsSecret || !!appSecret}
                    onBlur={() => { if (appSecret && feishu.appId) secretBound.current = true; }}
                    onChange={e => changeApplication({ appId: e.target.value })} />
                </div>
                <div>
                  <label className={label} htmlFor="app-secret">App Secret</label>
                  <input className={field} id="app-secret" type="password" autoComplete="new-password" value={appSecret}
                    placeholder={savedSecret ? `已保存 ${config.feishu.appSecretPreview}，留空保留` : "输入对应的应用密钥"} required={needsSecret}
                    onChange={e => {
                      secretBound.current = !!feishu.appId;
                      setSecretChanged(false);
                      fs.edit({ appSecret: e.target.value });
                      setChats([]);
                    }} />
                </div>
              </div>
              {(secretChanged || needsSecret) && !savedSecret && !appSecret && (
                <p role="status" className="text-sm text-amber-700 dark:text-amber-300">应用或平台已切换，请重新填写对应的 App Secret。</p>
              )}
              <div className="grid gap-4 md:grid-cols-3">
                <div>
                  <label className={label} htmlFor="recipient-type">接收目标类型</label>
                  <select className={field} id="recipient-type" value={receiveIdType}
                    onChange={e => fs.selectRecipient(e.target.value as ReceiveIdType)}>
                    {Object.entries(recipientNames).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label className={label} htmlFor="recipient">{receiveIdType === "email" ? "接收邮箱" : "接收目标 ID"}</label>
                  <input className={field} id="recipient" type={receiveIdType === "email" ? "email" : "text"}
                    value={receiveId} onChange={e => fs.edit({ receiveId: e.target.value })} placeholder={recipientHints[receiveIdType]} />
                </div>
              </div>

              {fs.pending.length > 0 && (
                <p role="status" className="text-sm text-amber-700 dark:text-amber-300">
                  {fs.pending.map(type => recipientNames[type]).join("、")} 有未保存的目标。保存仅应用当前类型，其他草稿会保留到离开设置页。
                </p>
              )}
              <details className="rounded-lg bg-zinc-50 p-3 text-sm dark:bg-zinc-950">
                <summary className="cursor-pointer font-medium">查询个人或群聊 ID</summary>
                <p className={`mt-2 ${hint}`}>查询使用已保存的应用凭证。{!lookupReady && "请先保存当前应用凭证，接收目标可暂时留空。"}</p>
                <div className="mt-3 grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                  <input id="lookup-email" form="lookup-person" value={lookupEmail} onChange={e => setLookupEmail(e.target.value)} aria-label="飞书邮箱" placeholder="飞书邮箱" className={field} />
                  <input id="lookup-phone" form="lookup-person" value={lookupMobile} onChange={e => setLookupMobile(e.target.value)} aria-label="手机号" placeholder="或手机号" className={field} />
                  <button type="submit" form="lookup-person" className={secondary} disabled={!lookupReady || !(lookupEmail.trim() || lookupMobile.trim())}>
                    <Search className="h-4 w-4" />查询个人
                  </button>
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" className={secondary} id="lookup-group" disabled={!lookupReady} onClick={() => void lookup(true)}>
                    <Users className="h-4 w-4" />拉取群聊列表
                  </button>
                  {chats.length > 0 && (
                    <select aria-label="机器人所在群聊" className={`${field} max-w-full flex-1`} value={receiveIdType === "chat_id" ? receiveId : ""} onChange={e => {
                      if (e.target.value) fs.selectRecipient("chat_id", e.target.value);
                    }}>
                      <option value="">选择群聊</option>
                      {chats.map(c => <option key={c.chatId} value={c.chatId}>{c.name} ({c.chatId})</option>)}
                    </select>
                  )}
                </div>
              </details>
              <Result result={fs.result} />
              <div className="flex flex-wrap items-center gap-2">
                <button type="submit" className={primary}>{busy === "fs-save" ? "保存中…" : "保存飞书配置"}</button>
                <button type="button" className={secondary} id="verify-feishu" onClick={() => void feishuAction("verify")}>
                  <CheckCircle2 className="h-4 w-4" />{busy === "fs-verify" ? "验证中…" : "验证应用凭证"}
                </button>
                <button type="button" className={secondary} id="test-feishu" onClick={e => {
                  if (e.currentTarget.form?.reportValidity()) void feishuAction("send");
                }}>
                  <Send className="h-4 w-4" />发送测试卡片
                </button>
                {fs.dirty && <button type="button" className={secondary} onClick={() => {
                  fs.reset();
                  setSecretChanged(false);
                  setChats([]);
                }}>{fs.pending.length ? "撤销全部飞书修改" : "撤销修改"}</button>}
              </div>
            </fieldset>
          </form>
        <details className="mt-4 rounded-lg border border-zinc-200 px-4 py-2.5 text-sm break-words dark:border-zinc-800">
          <summary id="feishu-guide" className="cursor-pointer font-semibold">飞书开放平台 4 步极简配置指引</summary>
          <ol className="mt-2.5 list-decimal space-y-1.5 pl-5 text-zinc-600 dark:text-zinc-400">
            <li>在飞书开放平台创建「企业自建应用」，在「应用能力」中开启<strong>机器人</strong>。</li>
            <li>
              在「权限管理」中开通：<code>im:message</code>、<code>im:message:send_as_bot</code>
              （如需按邮箱查 ID 再开 <code>contact:user.id:readonly</code>，如需选群再开{" "}
              <code>im:chat:readonly</code>）。
            </li>
            <li>进入「版本管理与发布」，创建版本并将<strong>可用范围</strong>包含你自己，点击发布。</li>
            <li>复制 <code>App ID</code> / <code>App Secret</code> 填到上方，验证凭证后填写目标并发送测试卡片。</li>
          </ol>
        </details>
        </section>
      )}
      <ConfirmDialog open={confirmSend} title="确认发送真实测试卡片？" danger={false}
        description={`应用 ${feishu.appId} 将向 ${targetName} 发送一张测试卡片。此操作不会保存配置。`}
        confirmLabel="确认发送" busy={busy === "fs-send"} onCancel={() => setConfirmSend(false)}
        onConfirm={() => void feishuAction("send")} />

      {section === "ai" && (
        <section className={panel}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold">AI 推理引擎</h2>
            <span className={ai.dirty ? "text-sm text-amber-700 dark:text-amber-300" : hint}>
              {ai.dirty ? "有未保存的修改" : enabled ? "已启用" : "未启用"}
            </span>
          </div>
          <p className={hint}>供微信通知分级、飞书摘要和草稿改写使用。测试按当前填写的参数运行，不会自动保存。</p>
          <form className="mt-4" onSubmit={e => { e.preventDefault(); void aiAction("save"); }}>
            <fieldset className="min-w-0 space-y-4" disabled={locked}>
              <div data-setting-row className="flex items-center justify-between gap-4 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
                <span className="text-sm font-medium">启用 AI 研判和草稿改写</span>
                <Switch id="ai-enabled" label="启用 AI 研判和草稿改写" checked={enabled} onChange={next => ai.edit({ enabled: next })} />
              </div>
              <div className="grid gap-4 md:grid-cols-4">
                <div className="md:col-span-2">
                  <label className={label} htmlFor="ai-provider">模型来源</label>
                  <select id="ai-provider" className={field} value={provider} onChange={e => {
                    const next = e.target.value as AIProvider;
                    setAiModels([]);
                    ai.edit({ provider: next });
                  }}>
                    {Object.entries(providerNames).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </select>
                </div>
                <div>
                  <label htmlFor="effort" className={label}>推理强度</label>
                  <select id="effort" className={field} value={reasoningEffort} onChange={e => ai.editProfile({ reasoningEffort: e.target.value as ReasoningEffort })}>
                    <option value="default">默认</option>
                    <option value="none">关闭</option>
                    <option value="minimal">极低</option>
                    <option value="low">低</option>
                    <option value="medium">中</option>
                    <option value="high">高</option>
                    <option value="xhigh">极高</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="timeout" className={label}>超时（秒）</label>
                  <input id="timeout" className={field} type="number" min={2} max={180} step="any" required value={timeoutSeconds || ""}
                    onChange={e => ai.editProfile({ timeoutSeconds: Number(e.target.value) })} />
                </div>
              </div>
              {providerHint && <p role="status" className={hint}>{providerHint}</p>}
              {ai.pending.length > 0 && (
                <p role="status" className="text-sm text-amber-700 dark:text-amber-300">
                  {ai.pending.map(id => providerNames[id]).join("、")} 还有未保存的修改。保存仅应用当前来源，其他草稿会保留到离开设置页。
                </p>
              )}
              {provider === "openai" ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <span id="ai-presets" tabIndex={-1} className={hint}>快捷预设</span>
                    {AI_PRESETS.map(p => (
                      <button key={p.label} type="button" onClick={() => changeUrl(p.baseUrl, p.model)}
                        className="rounded-full border border-zinc-200 px-3 py-1.5 text-xs font-medium hover:border-blue-500 hover:text-blue-600 dark:border-zinc-700">{p.label}</button>
                    ))}
                  </div>
                  <div className="grid gap-4 md:grid-cols-2">
                    <div>
                      <label className={label} htmlFor="ai-base">API Base URL</label>
                      <input id="ai-base" type="url" className={field} value={baseUrl} required={enabled} placeholder="https://api.openai.com/v1"
                        aria-describedby="api-url-hint"
                        onChange={e => changeUrl(e.target.value)} />
                    </div>
                    <div>
                      <label className={label} htmlFor="ai-key">API Key</label>
                      <input id="ai-key" type="password" autoComplete="new-password" className={field} value={apiKey}
                        placeholder={savedKey ? `已保存 ${config.ai.apiKeyPreview}，留空保留` : "填写此接口的密钥"}
                        onChange={e => { ai.editProfile({ apiKey: e.target.value }); setAiModels([]); }} />
                    </div>
                  </div>
                  <p id="api-url-hint" className={`${hint} [overflow-wrap:anywhere]`}>多数服务的地址需包含 /v1。系统会自动追加 /models、/chat/completions 或 /responses。</p>
                  {originChanged && !apiKey && <p className="text-sm text-amber-700 dark:text-amber-300">服务地址已变更，原密钥不会沿用。请填写新地址对应的密钥。</p>}
                  <div>
                    <label className={label} htmlFor="model-name">模型名称</label>
                    <div className="flex flex-wrap gap-2">
                      <input id="model-name" className={`${field} flex-1`} required={enabled} value={model} placeholder="gpt-4o-mini"
                        onChange={e => ai.editProfile({ model: e.target.value })} />
                      <button type="button" className={secondary} onClick={() => void aiAction("models")}>
                        <ListFilter className="h-4 w-4" />{busy === "ai-models" ? "获取中…" : "获取模型"}
                      </button>
                    </div>
                    {aiModels.length > 0 && (
                      <select className={`${field} mt-2`} aria-label="可用模型" value={aiModels.includes(model) ? model : ""}
                        onChange={e => { if (e.target.value) ai.editProfile({ model: e.target.value }); }}>
                        <option value="">选择已获取的模型（共 {aiModels.length} 个）</option>
                        {aiModels.map(m => <option key={m} value={m}>{m}</option>)}
                      </select>
                    )}
                  </div>
                </>
              ) : (
                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <label className={label} htmlFor="cli-model">模型名称（可选）</label>
                    <input id="cli-model" className={field} placeholder="留空使用本地订阅默认模型" value={model}
                      onChange={e => ai.editProfile({ model: e.target.value })} />
                  </div>
                  <div>
                    <label className={label} htmlFor="cli-bin">本机 CLI 路径（可选）</label>
                    <input id="cli-bin" className={field} placeholder={provider === "agy_cli" ? "自动查找 agy" : "自动查找 codex"} value={cliBin}
                      onChange={e => ai.editProfile({ cliBin: e.target.value })} />
                  </div>
                  <p className={`${hint} md:col-span-2`}>复用本机已登录的 CLI 订阅，无需填写 API Key。</p>
                </div>
              )}
              <details className="rounded-lg bg-zinc-50 p-3 text-sm dark:bg-zinc-950">
                <summary className="cursor-pointer font-medium">高级设置 · 微信通知研判提示词</summary>
                <textarea id="ai-prompt" rows={5} className={`${field} mt-3`} aria-label="微信通知研判提示词"
                  value={systemPrompt} onChange={e => ai.edit({ systemPrompt: e.target.value })} />
              </details>
              <Result result={ai.result} />
              <div className="flex flex-wrap items-center gap-2">
                <button type="submit" className={primary}>{busy === "ai-save" ? "保存中…" : "保存 AI 配置"}</button>
                <button type="button" className={secondary} id="test-ai" onClick={() => void aiAction("test")}>
                  {busy === "ai-test" ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  {busy === "ai-test" ? `正在测试 · ${elapsed}s` : "测试 AI 连通"}
                </button>
                {ai.dirty && <button type="button" className={secondary} onClick={() => { ai.reset(); setAiModels([]); }}>
                  {ai.pending.length ? "撤销全部 AI 修改" : "撤销修改"}
                </button>}
              </div>
            </fieldset>
            {busy === "ai-test" && (
              <button type="button" className={`${secondary} mt-2`} onClick={() => probe.current?.abort()}>
                <X className="h-4 w-4" />停止等待
              </button>
            )}
          </form>
        </section>
      )}

      {section === "general" && (
        <>
          <section className={panel}>
            <h2 id="runtime" tabIndex={-1} className="flex items-center gap-2 text-base font-semibold"><HardDrive className="h-4 w-4 text-blue-600" />当前环境</h2>
            <div className="mt-3 flex flex-wrap gap-2 text-sm">
              <span>{overview?.runtimeMode === "desktop" ? "桌面端" : overview?.runtimeMode === "server" ? "独立服务" : "本地服务"} · {overview?.hostname} · v{overview?.version}</span>
              <span className="flex items-center gap-1.5 text-zinc-600 dark:text-zinc-400">
                <Lock className="h-3.5 w-3.5" />{overview?.secretEncryptionActive ? `系统凭证加密已启用（${overview.secretEncryptionBackend}）` : "系统凭证加密未启用"}
              </span>
            </div>
            <p id="data-directory" tabIndex={-1} className="mt-3 break-all rounded-lg bg-zinc-50 p-3 font-mono text-sm dark:bg-zinc-950">{overview?.dataDir || "正在读取数据目录…"}</p>
            <p className={`${hint} mt-2`}>当前配置和记忆保存在此目录。桌面端与源码启动的服务可能使用不同的数据目录。</p>
          </section>
          <section className={panel}>
            <h2 id="interface-mode" tabIndex={-1} className="text-base font-semibold">界面使用模式</h2>
            <p className={`${hint} mt-1`}>办公模式隐藏代码助手和本地工程入口。切换界面会立即生效，后台能力默认保持原状。</p>
            <p className={`${hint} mt-1`}>/ai 监听{config.aiCommand.enabled ? "已开启" : "已关闭"} · 工程注入{config.memory.injectProjectsIntoDrafts ? "已开启" : "已关闭"} · 自动排查{config.memory.autoInvestigateOnDraft ? "已开启" : "已关闭"}</p>
            <label className="mt-4 flex items-start gap-2 text-sm">
              <input id="pause-developer" type="checkbox" checked={disableDevelopment} disabled={locked} className="mt-0.5 h-4 w-4 shrink-0"
                onChange={e => setDisableDevelopment(e.target.checked)} />
              应用办公模式时同时关闭 /ai 监听、工程注入和自动排查。切回研发模式后需手动重新启用。
            </label>
            <div className="mt-4 flex flex-wrap gap-2">
              <button type="button" className={uiMode === "standard" ? primary : secondary} aria-pressed={uiMode === "standard"}
                disabled={locked || (uiMode === "standard" && !disableDevelopment)} onClick={() => void handleSwitchUiMode("standard")}>
                {disableDevelopment ? "应用办公模式并关闭三项能力" : "通用办公模式"}
              </button>
              <button type="button" className={uiMode === "developer" ? primary : secondary} aria-pressed={uiMode === "developer"}
                disabled={locked || uiMode === "developer"} onClick={() => void handleSwitchUiMode("developer")}>研发工程师模式</button>
            </div>
            <div className="mt-5 flex items-start justify-between gap-4 border-t border-zinc-200 pt-4 dark:border-zinc-800">
              <div className="min-w-0">
                <h3 className="text-sm font-medium">企业扩展 · 字节研发平台</h3>
                <p className={`${hint} mt-1`}>仅适用于有平台权限的团队。关闭后暂停工单巡检，移除专用工具提示，保留原配置与提案。</p>
                {!config.extensions.bytedance && config.meegoAgent.enabled && (
                  <p className="mt-1 text-sm text-amber-700 dark:text-amber-300">重新开启后将恢复原有的后台巡检。</p>
                )}
                {config.extensions.bytedance && (
                  <button type="button" className="mt-2 inline-flex items-center gap-1 text-sm text-blue-600 dark:text-blue-400"
                    onClick={() => navigate("/plugins#meego/projectKeys")}>
                    管理 Meego 巡检<ArrowUpRight className="size-4" />
                  </button>
                )}
              </div>
              <Switch id="enterprise-extension" label="字节研发平台扩展" checked={config.extensions.bytedance}
                disabled={locked} onChange={next => void handleEnterpriseChange(next)} />
            </div>
          </section>
          <section className={panel}>
            <h2 className="text-base font-semibold">数字记忆与配置迁移</h2>
            <p className={`${hint} mt-1`}>备份包含记忆、托管事项和进展原文、联系人画像、回复样本和配置，请妥善保管。飞书密钥、AI API Key 和授权令牌不会导出或被恢复覆盖。恢复时保留本机的企业扩展和工单巡检开关。导入的未完成事项会暂停，需重新选择本地工程。</p>
            {changed && <p className="mt-2 text-sm text-amber-700 dark:text-amber-300">备份只包含已保存的配置。导入前请先保存或撤销其他分区的修改。</p>}
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button type="button" disabled={locked} className={primary} id="export-backup" onClick={() => void handleExportBackup()}>
                <Download className="h-4 w-4" />{busy === "backup-export" ? "导出中…" : "导出 JSON 备份"}
              </button>
              <select className={`${field} max-w-48`} id="restore-mode" aria-label="备份导入模式" disabled={locked || changed} value={restoreMode}
                onChange={e => setRestoreMode(e.target.value as "merge" | "replace")}>
                <option value="merge">合并去重（推荐）</option>
                <option value="replace">清空后覆盖</option>
              </select>
              <button type="button" disabled={locked || changed} className={secondary} id="import-backup" onClick={() => fileInputRef.current?.click()}>
                <Upload className="h-4 w-4" />导入备份
              </button>
              <input ref={fileInputRef} type="file" aria-label="选择备份文件" accept=".json,application/json" onChange={e => void handlePickBackupFile(e)} className="hidden" />
            </div>
          </section>
        </>
      )}

      <ConfirmDialog
        open={pendingBackup !== null}
        danger={restoreMode === "replace"}
        title={restoreMode === "replace" ? "确认覆盖恢复备份？" : "确认合并导入备份？"}
        description={
          pendingBackup
            ? `备份时间：${pendingBackup.exportedAt || "未知"}\n包含：${pendingBackup.memories?.length ?? 0} 条记忆、${pendingBackup.contactProfiles?.length ?? 0} 个联系人画像、${pendingBackup.replySamples?.length ?? 0} 条风格样本。\n${
                restoreMode === "replace"
                  ? "覆盖模式将先清空本机现有记忆、联系人与样本，再导入备份（本机已保存的密钥不受影响）。" +
                    (pendingBackup.matters ? "本机托管事项将替换为备份中的 " + pendingBackup.matters.length + " 项。" : "旧版备份不覆盖托管事项，原承诺关联会失效。")
                  : "合并模式将合并记忆与样本。同名同会话的联系人画像可能更新。"
              }${pendingBackup.config ? "\n将同时恢复备份中的规则和非密钥配置。" + connectionNotice(preservedConnections(config, pendingBackup.config)) : ""}`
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
