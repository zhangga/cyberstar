import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitCommitHorizontal,
  MessageSquareShare,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Upload,
} from "lucide-react";
import type {
  AiCommandCommitMode,
  AiCommandCounts,
  AiCommandEngine,
  AiCommandRecord,
  CopilotDraftRecord,
  LocalProjectRecord,
  SafeAppConfig,
} from "../../shared/schemas.js";
import { api } from "../lib/api";
import { Badge, Switch } from "../components/Badge";
import { ConfirmDialog } from "../components/ConfirmDialog";

const STATUS_META: Record<string, { label: string; tone: string }> = {
  queued: { label: "排队中", tone: "standby" },
  running: { label: "执行中", tone: "standby" },
  awaiting_confirm: { label: "待确认提交", tone: "high" },
  committing: { label: "提交中", tone: "standby" },
  committed: { label: "已提交", tone: "live" },
  completed: { label: "已完成", tone: "forwarded" },
  reverted: { label: "已撤销", tone: "filtered" },
  cancelled: { label: "已取消", tone: "filtered" },
  failed: { label: "失败", tone: "failed" },
};

const ENGINE_LABELS: Record<AiCommandEngine, string> = {
  codex_cli: "Codex CLI (codex exec)",
  agy_cli: "Antigravity CLI (agy)",
  openai_tools: "OpenAI API + 本地工具",
};

export function AiCommandPage({
  config,
  refreshSignal,
  onReloadApp,
  onToast,
}: {
  config: SafeAppConfig | null;
  refreshSignal: number;
  onReloadApp: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [commands, setCommands] = useState<AiCommandRecord[]>([]);
  const [counts, setCounts] = useState<AiCommandCounts | null>(null);
  const [projects, setProjects] = useState<LocalProjectRecord[]>([]);
  const [recentDrafts, setRecentDrafts] = useState<CopilotDraftRecord[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [expandedDiff, setExpandedDiff] = useState<Record<number, boolean>>({});
  const [commitMsgMap, setCommitMsgMap] = useState<Record<number, string>>({});
  const [replyTextMap, setReplyTextMap] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<
    | null
    | { type: "clear" }
    | { type: "commit-push"; cmd: AiCommandRecord }
    | { type: "revert"; cmd: AiCommandRecord }
  >(null);
  const dirtyCommitIdsRef = useRef<Set<number>>(new Set());
  const dirtyReplyIdsRef = useRef<Set<number>>(new Set());

  // Manual trigger / test form
  const [cmdText, setCmdText] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState<number>(0);
  const [selectedDraftId, setSelectedDraftId] = useState<number>(0);
  const [sendCard, setSendCard] = useState(true);

  // Config state
  const [enabled, setEnabled] = useState(true);
  const [prefix, setPrefix] = useState("/ai");
  const [engine, setEngine] = useState<AiCommandEngine>("codex_cli");
  const [commitMode, setCommitMode] = useState<AiCommandCommitMode>("confirm_before_commit");
  const [allowDirectCommitKeyword, setAllowDirectCommitKeyword] = useState(false);
  const [timeoutSeconds, setTimeoutSeconds] = useState(300);
  const [lookbackMinutes, setLookbackMinutes] = useState(15);
  const [codexModel, setCodexModel] = useState("");
  const [agyModel, setAgyModel] = useState("");
  const [extraSystemPrompt, setExtraSystemPrompt] = useState("");

  useEffect(() => {
    if (!config?.aiCommand) return;
    const c = config.aiCommand;
    setEnabled(c.enabled);
    setPrefix(c.prefix || "/ai");
    setEngine(c.engine);
    setCommitMode(c.commitMode);
    setAllowDirectCommitKeyword(c.allowDirectCommitKeyword);
    setTimeoutSeconds(c.timeoutSeconds);
    setLookbackMinutes(c.lookbackMinutes);
    setCodexModel(c.codexModel);
    setAgyModel(c.agyModel);
    setExtraSystemPrompt(c.extraSystemPrompt);
  }, [config]);

  const loadData = useCallback(async () => {
    try {
      const [cmdRes, projRes, draftRes] = await Promise.all([
        api.listAiCommands({ status: statusFilter, limit: 50 }),
        api.listLocalProjects(),
        api.listCopilotDrafts({ limit: 10 }),
      ]);
      setCommands(cmdRes.items);
      setCounts(cmdRes.counts);
      setProjects(projRes.items);
      setRecentDrafts(draftRes.items);
      const liveIds = new Set<number>(cmdRes.items.map((item) => item.id));
      setCommitMsgMap((prev) => {
        const next: Record<number, string> = {};
        for (const item of cmdRes.items) {
          if (dirtyCommitIdsRef.current.has(item.id) && item.id in prev) {
            next[item.id] = prev[item.id];
          } else if (item.commitMessage) {
            next[item.id] = item.commitMessage;
          }
        }
        for (const id of Array.from(dirtyCommitIdsRef.current)) {
          if (!liveIds.has(id)) dirtyCommitIdsRef.current.delete(id);
        }
        return next;
      });
      setReplyTextMap((prev) => {
        const next: Record<number, string> = {};
        for (const item of cmdRes.items) {
          if (dirtyReplyIdsRef.current.has(item.id) && item.id in prev) {
            next[item.id] = prev[item.id];
          } else {
            const fallback =
              item.suggestedChatReply ||
              (item.commitHash
                ? `${item.summary || "问题已修复"}（已提交 ${item.commitHash}）。`
                : item.summary);
            if (fallback) next[item.id] = fallback;
          }
        }
        for (const id of Array.from(dirtyReplyIdsRef.current)) {
          if (!liveIds.has(id)) dirtyReplyIdsRef.current.delete(id);
        }
        return next;
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    }
  }, [statusFilter, onToast]);

  useEffect(() => {
    void loadData();
  }, [loadData, refreshSignal]);

  async function handleToggleEnabled(next: boolean) {
    setBusy("toggle");
    try {
      await api.updateConfig({ aiCommand: { enabled: next } });
      setEnabled(next);
      onToast(`/ai 聊天指令监听已${next ? "开启" : "关闭"}`, "ok");
      await onReloadApp();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveConfig(e: FormEvent) {
    e.preventDefault();
    setBusy("save-cfg");
    try {
      await api.updateConfig({
        aiCommand: {
          enabled,
          prefix: prefix.trim() || "/ai",
          engine,
          commitMode,
          allowDirectCommitKeyword,
          timeoutSeconds: Math.max(30, Math.min(1800, Number(timeoutSeconds) || 300)),
          lookbackMinutes: Math.max(1, Math.min(120, Number(lookbackMinutes) || 15)),
          codexModel: codexModel.trim(),
          agyModel: agyModel.trim(),
          extraSystemPrompt: extraSystemPrompt.trim(),
        },
      });
      onToast("/ai 代码助手配置已保存并生效", "ok");
      await onReloadApp();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleRunCommand(e: FormEvent) {
    e.preventDefault();
    if (!cmdText.trim()) {
      onToast("请输入要执行的 /ai 指令", "err");
      return;
    }
    setBusy("run");
    try {
      const res = await api.runAiCommand({
        rawText: cmdText.trim(),
        projectId: selectedProjectId || undefined,
        linkedDraftId: selectedDraftId || undefined,
        sendCard,
      });
      setCmdText("");
      onToast(`已派发 /ai 任务 #${res.item.id}（${ENGINE_LABELS[res.item.engine]}）`, "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleCommit(cmd: AiCommandRecord, push: boolean) {
    setBusy(`commit-${cmd.id}-${push ? "push" : "local"}`);
    try {
      const msg = (commitMsgMap[cmd.id] ?? cmd.commitMessage).trim();
      const res = await api.commitAiCommand(cmd.id, { commitMessage: msg, push });
      dirtyCommitIdsRef.current.delete(cmd.id);
      onToast(
        res.item.pushed
          ? `任务 #${cmd.id} 已提交并推送（${res.item.commitHash}）`
          : res.item.errorMessage || `任务 #${cmd.id} 已本地提交（${res.item.commitHash}）`,
        res.item.errorMessage ? "err" : "ok",
      );
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadData();
    } finally {
      setBusy(null);
      setConfirmState(null);
    }
  }

  async function handlePush(cmd: AiCommandRecord) {
    setBusy(`push-${cmd.id}`);
    try {
      await api.pushAiCommand(cmd.id);
      onToast(`任务 #${cmd.id} 已成功推送到远端`, "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
      await loadData();
    } finally {
      setBusy(null);
    }
  }

  async function handleRevert(cmd: AiCommandRecord) {
    setBusy(`revert-${cmd.id}`);
    try {
      await api.revertAiCommand(cmd.id);
      onToast(`已撤销任务 #${cmd.id} 的本次代码改动`, "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
      setConfirmState(null);
    }
  }

  async function handleCancel(cmd: AiCommandRecord) {
    setBusy(`cancel-${cmd.id}`);
    try {
      await api.cancelAiCommand(cmd.id);
      onToast(`已取消任务 #${cmd.id}`, "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleRetry(cmd: AiCommandRecord) {
    setBusy(`retry-${cmd.id}`);
    try {
      await api.retryAiCommand(cmd.id);
      onToast(`已重新启动任务 #${cmd.id}`, "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleNotifyChat(cmd: AiCommandRecord) {
    setBusy(`notify-${cmd.id}`);
    try {
      const text = (replyTextMap[cmd.id] ?? cmd.suggestedChatReply).trim();
      await api.notifyAiCommandChat(cmd.id, text);
      dirtyReplyIdsRef.current.delete(cmd.id);
      onToast(`已将修复结果同步发送到「${cmd.linkedChatName || "原会话"}」`, "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
    }
  }

  async function handleClear() {
    setBusy("clear");
    try {
      const res = await api.clearAiCommands();
      dirtyCommitIdsRef.current.clear();
      dirtyReplyIdsRef.current.clear();
      setCommitMsgMap({});
      setReplyTextMap({});
      setExpandedDiff({});
      onToast(`已清空 ${res.deleted} 条 /ai 任务历史`, "ok");
      await loadData();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(null);
      setConfirmState(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Terminal className="h-6 w-6 text-emerald-600" />
            <h1 className="text-2xl font-bold tracking-tight">/ai 聊天指令与代码自动修复</h1>
          </div>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            你在任意飞书会话（机器人私聊、群聊、单聊）发送以 <code>{prefix || "/ai"}</code>{" "}
            开头的消息，CyberStar 自动关联副驾定位上下文、调用本地代码引擎改代码并跑验证，结果与 Diff 卡片私发给你确认提交（支持 Git / SVN）。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 dark:border-zinc-800 dark:bg-zinc-900">
            <span className="text-xs font-medium">监听我的 {prefix || "/ai"} 消息</span>
            <Switch
              checked={enabled}
              disabled={busy !== null}
              onChange={(next) => void handleToggleEnabled(next)}
            />
          </div>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void loadData()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-medium hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
          >
            <RefreshCw className="h-4 w-4" />
            刷新
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-zinc-500">待确认提交</div>
          <div className="mt-1 text-2xl font-bold text-amber-600">{counts?.awaitingConfirm ?? 0}</div>
        </div>
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-zinc-500">执行 / 排队中</div>
          <div className="mt-1 text-2xl font-bold text-blue-600">{counts?.running ?? 0}</div>
        </div>
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-zinc-500">已提交代码</div>
          <div className="mt-1 text-2xl font-bold text-emerald-600">{counts?.committed ?? 0}</div>
        </div>
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="text-xs text-zinc-500">累计指令数</div>
          <div className="mt-1 text-2xl font-bold text-zinc-800 dark:text-zinc-100">
            {counts?.total ?? 0}
          </div>
        </div>
      </div>

      {/* Top Grid: Manual Workbench + Config */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Manual Dispatch / Simulator */}
        <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-center gap-2">
            <Play className="h-4 w-4 text-emerald-600" />
            <h2 className="text-base font-semibold">控制台直接下发 / 联调 /ai 指令</h2>
          </div>
          <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
            等价于在飞书里发送 <code>{prefix || "/ai"} ...</code>。可关联某条副驾草稿（如报错定位草稿）并指定目标本地工程。
          </p>

          <form onSubmit={handleRunCommand} className="mt-4 space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium">指定本地工程（可选）</label>
                <select
                  value={selectedProjectId}
                  onChange={(e) => setSelectedProjectId(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                >
                  <option value={0}>自动匹配关联工程</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.gitBranch || "目录"})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">关联副驾草稿上下文（可选）</label>
                <select
                  value={selectedDraftId}
                  onChange={(e) => setSelectedDraftId(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                >
                  <option value={0}>自动识别最近草稿 / 不关联</option>
                  {recentDrafts.map((d) => (
                    <option key={d.id} value={d.id}>
                      #{d.id} · {d.senderName || d.chatName}: {(d.aiSummary || d.originalText).slice(0, 28)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium">指令内容</label>
              <textarea
                rows={4}
                value={cmdText}
                onChange={(e) => setCmdText(e.target.value)}
                placeholder={`${prefix || "/ai"} 把上面定位到的三个 checker 编译报错修复，并跑一次 compileJava 验证`}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none focus:border-emerald-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <label className="inline-flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={sendCard}
                  onChange={(e) => setSendCard(e.target.checked)}
                />
                同步在飞书机器人窗口推送进度与 Diff 确认卡片
              </label>
              <button
                type="submit"
                disabled={busy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                {busy === "run" ? "派发中..." : "执行 /ai 指令"}
              </button>
            </div>
          </form>

          <div className="mt-4 rounded-lg border border-zinc-200/80 bg-zinc-50 p-3 text-[11px] leading-relaxed text-zinc-600 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400">
            <div className="font-semibold text-zinc-800 dark:text-zinc-200">飞书聊天里怎么用？</div>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              <li>
                在 <strong>CyberStar 机器人窗口</strong>直接回复草稿卡片或发{" "}
                <code>{prefix || "/ai"} 帮我把上面那个问题改好并提交</code>（自动继承刚才那条定位草稿与原群聊）。
              </li>
              <li>
                在 <strong>任意群聊 / 同事单聊</strong> 发 <code>{prefix || "/ai"} ...</code>，进度和 Diff
                卡片只会<strong>私发给你本人</strong>，提交完可一键将修复结果同步回原群。
              </li>
              <li>
                双通道触发：零配置轮询自动生效；若在飞书副驾页点过「一键补齐二期权限与回调」开启{" "}
                <code>im.message.receive_v1</code>，机器人私聊发 <code>{prefix || "/ai"}</code> 秒级响应。
              </li>
            </ul>
          </div>
        </div>

        {/* Strategy & Safety Config */}
        <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-blue-600" />
            <h2 className="text-base font-semibold">执行引擎与提交安全策略</h2>
          </div>

          <form onSubmit={handleSaveConfig} className="mt-3 space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-medium">触发前缀</label>
                <input
                  value={prefix}
                  onChange={(e) => setPrefix(e.target.value)}
                  placeholder="/ai"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 font-mono text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">本地代码执行引擎</label>
                <select
                  value={engine}
                  onChange={(e) => setEngine(e.target.value as AiCommandEngine)}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                >
                  <option value="codex_cli">Codex CLI（codex exec，推荐）</option>
                  <option value="agy_cli">Antigravity CLI（agy --mode accept-edits）</option>
                  <option value="openai_tools">CyberStar 已配 OpenAI 模型 + 本地编辑工具</option>
                </select>
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium">修改代码后的提交策略</label>
              <select
                value={commitMode}
                onChange={(e) => setCommitMode(e.target.value as AiCommandCommitMode)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
              >
                <option value="confirm_before_commit">
                  先改代码并验证 → 卡片审查 Diff，点按钮再 Commit/Push（推荐，最安全）
                </option>
                <option value="auto_local_commit">
                  自动本地 git commit，点卡片按钮再 push（SVN 仍需卡片确认）
                </option>
                <option value="auto_commit_and_push">
                  全自动闭环：改完验证通过直接 commit 并 push（含 SVN commit）
                </option>
              </select>
            </div>

            <label className="flex items-start gap-2 rounded-lg border border-amber-200/80 bg-amber-50/50 p-2.5 text-xs text-zinc-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-zinc-200">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={allowDirectCommitKeyword}
                onChange={(e) => setAllowDirectCommitKeyword(e.target.checked)}
              />
              <span>
                <strong>关键词快捷放行：</strong>当我在 <code>{prefix || "/ai"}</code>{" "}
                指令里明确写「直接提交 / 自动提交 / 直接push」时，允许跳过卡片确认直接执行提交并推送
              </span>
            </label>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-medium">单任务超时（秒）</label>
                <input
                  type="number"
                  min={30}
                  max={1800}
                  value={timeoutSeconds}
                  onChange={(e) => setTimeoutSeconds(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">指令回溯窗口（分钟）</label>
                <input
                  type="number"
                  min={1}
                  max={120}
                  value={lookbackMinutes}
                  onChange={(e) => setLookbackMinutes(Number(e.target.value))}
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">Codex 指定模型（留空用默认）</label>
                <input
                  value={codexModel}
                  onChange={(e) => setCodexModel(e.target.value)}
                  placeholder="留空沿用本机 Codex 默认模型"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 font-mono text-[11px] outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium">AGY 指定模型（留空用默认）</label>
                <input
                  value={agyModel}
                  onChange={(e) => setAgyModel(e.target.value)}
                  placeholder="留空沿用本机 AGY 默认模型"
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 font-mono text-[11px] outline-none dark:border-zinc-700 dark:bg-zinc-950"
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium">附加工程规范 / 提交约束（可选）</label>
              <textarea
                rows={2}
                value={extraSystemPrompt}
                onChange={(e) => setExtraSystemPrompt(e.target.value)}
                placeholder="例如：修改 Java checker 后务必运行 ./gradlew :checker:compileJava；commit message 使用中文前缀 feat/fix。"
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busy !== null}
                className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {busy === "save-cfg" ? "保存中..." : "保存 /ai 策略配置"}
              </button>
            </div>
          </form>
        </div>
      </div>

      {/* Task History & Diff Review */}
      <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <GitCommitHorizontal className="h-4 w-4 text-emerald-600" />
            <h2 className="text-base font-semibold">/ai 任务记录与 Diff 审查</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                ["all", "全部"],
                ["awaiting_confirm", "待确认提交"],
                ["running", "执行中"],
                ["committed", "已提交"],
                ["completed", "已完成"],
                ["failed", "失败"],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setStatusFilter(val)}
                className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  statusFilter === val
                    ? "bg-emerald-600 text-white"
                    : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                }`}
              >
                {label}
              </button>
            ))}
            {commands.length > 0 && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => setConfirmState({ type: "clear" })}
                className="inline-flex items-center gap-1 rounded-full border border-zinc-200 px-2.5 py-1 text-xs text-zinc-500 hover:border-rose-300 hover:text-rose-600 dark:border-zinc-700 dark:text-zinc-400 dark:hover:border-rose-500/50 dark:hover:text-rose-400"
              >
                <Trash2 className="h-3 w-3" />
                清空
              </button>
            )}
          </div>
        </div>

        {commands.length === 0 ? (
          <div className="mt-4 rounded-lg border border-dashed border-zinc-200 py-10 text-center text-xs text-zinc-400 dark:border-zinc-800">
            暂无 /ai 任务记录。你可以直接在飞书里发送 <code>{prefix || "/ai"} 帮我查下最近提交</code>{" "}
            或在上方控制台下发一条指令试试。
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            {commands.map((cmd) => {
              const meta = STATUS_META[cmd.status] ?? { label: cmd.status, tone: "neutral" };
              const showDiff = Boolean(expandedDiff[cmd.id] ?? cmd.status === "awaiting_confirm");
              const commitVal = commitMsgMap[cmd.id] ?? cmd.commitMessage;
              const replyVal =
                replyTextMap[cmd.id] ??
                cmd.suggestedChatReply ??
                (cmd.commitHash ? `${cmd.summary}（已提交 ${cmd.commitHash}）。` : cmd.summary);

              return (
                <div
                  key={cmd.id}
                  className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-4 dark:border-zinc-800 dark:bg-zinc-950/70"
                >
                  {/* Top Row */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-bold text-zinc-500">#{cmd.id}</span>
                      <Badge tone={meta.tone}>{meta.label}</Badge>
                      {cmd.projectName && (
                        <Badge tone="neutral">
                          <span className="inline-flex items-center gap-1">
                            <GitBranch className="h-3 w-3" />
                            {cmd.projectName}
                            {cmd.vcsBranch ? ` · ${cmd.vcsBranch}` : ""}
                            {cmd.vcsType !== "none" ? ` (${cmd.vcsType})` : ""}
                          </span>
                        </Badge>
                      )}
                      <Badge tone="neutral">{ENGINE_LABELS[cmd.engine] ?? cmd.engine}</Badge>
                      {cmd.linkedDraftId > 0 && (
                        <Badge tone="standby">关联草稿 #{cmd.linkedDraftId}</Badge>
                      )}
                      {cmd.commitHash && (
                        <Badge tone="live">
                          {cmd.commitHash}
                          {cmd.pushed ? " · 已推送" : " · 仅本地"}
                        </Badge>
                      )}
                    </div>
                    <span className="text-[11px] text-zinc-400">
                      {cmd.isBotDm ? "机器人私聊" : cmd.chatName || "控制台"}
                      {cmd.durationMs > 0 ? ` · ${(cmd.durationMs / 1000).toFixed(1)}s` : ""} ·{" "}
                      {new Date(cmd.createdAt).toLocaleString("zh-CN", { hour12: false })}
                    </span>
                  </div>

                  {/* Instruction & Analysis */}
                  <div className="mt-2.5 space-y-1.5 text-xs">
                    <div className="rounded-lg bg-white px-3 py-2 font-medium text-zinc-800 dark:bg-zinc-900 dark:text-zinc-100">
                      <span className="mr-1.5 font-mono text-emerald-600">{prefix || "/ai"}</span>
                      {cmd.instruction}
                    </div>
                    {cmd.summary && (
                      <div>
                        <span className="font-semibold text-blue-600 dark:text-blue-400">结论：</span>
                        <span>{cmd.summary}</span>
                      </div>
                    )}
                    {cmd.analysis && (
                      <div className="whitespace-pre-wrap rounded-lg bg-white/80 p-2.5 text-[11px] leading-relaxed text-zinc-700 dark:bg-zinc-900/70 dark:text-zinc-300">
                        {cmd.analysis}
                      </div>
                    )}
                    {cmd.verification && (
                      <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                        验证：{cmd.verification}
                      </div>
                    )}
                    {cmd.errorMessage && (
                      <div className="text-rose-600 dark:text-rose-400">
                        异常：{cmd.errorMessage}
                      </div>
                    )}
                  </div>

                  {/* Changed Files + Collapsible Diff */}
                  {cmd.changedFiles.length > 0 && (
                    <div className="mt-3 rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedDiff((prev) => ({ ...prev, [cmd.id]: !showDiff }))
                        }
                        className="flex w-full items-center justify-between text-left text-xs font-semibold text-zinc-700 dark:text-zinc-200"
                      >
                        <span className="inline-flex items-center gap-1.5">
                          {showDiff ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          )}
                          改动文件（{cmd.changedFiles.length} 个）
                        </span>
                        <span className="text-[11px] font-normal text-blue-600">
                          {showDiff ? "收起 Diff" : "展开 Diff"}
                        </span>
                      </button>

                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {cmd.changedFiles.map((f) => (
                          <span
                            key={f.relPath}
                            className="inline-flex items-center gap-1 rounded bg-zinc-100 px-2 py-0.5 font-mono text-[11px] text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                          >
                            <span className="font-bold text-amber-600">{f.status}</span>
                            {f.relPath}
                          </span>
                        ))}
                      </div>

                      {showDiff && cmd.diffPreview && (
                        <pre className="mt-2.5 max-h-72 overflow-auto rounded-lg bg-zinc-950 p-3 font-mono text-[11px] leading-relaxed text-zinc-100">
                          {cmd.diffPreview}
                        </pre>
                      )}
                    </div>
                  )}

                  {/* Commit Confirmation Area */}
                  {cmd.status === "awaiting_confirm" && cmd.changedFiles.length > 0 && (
                    <div className="mt-3 space-y-2 rounded-lg border border-amber-200/80 bg-amber-50/40 p-3 dark:border-amber-500/30 dark:bg-amber-500/10">
                      {cmd.vcsType !== "none" && (
                        <div>
                          <label className="mb-1 block text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                            Commit Message（确认无误后点击下方按钮提交）
                          </label>
                          <input
                            value={commitVal}
                            onChange={(e) => {
                              dirtyCommitIdsRef.current.add(cmd.id);
                              setCommitMsgMap((prev) => ({ ...prev, [cmd.id]: e.target.value }));
                            }}
                            className="w-full rounded-lg border border-zinc-200 bg-white px-3 py-1.5 font-mono text-xs outline-none focus:border-emerald-500 dark:border-zinc-700 dark:bg-zinc-900"
                          />
                        </div>
                      )}
                      <div className="flex flex-wrap gap-2">
                        {cmd.vcsType !== "none" && (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => setConfirmState({ type: "commit-push", cmd })}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {cmd.vcsType === "svn" ? "确认 SVN Commit" : "确认 Commit 并 Push"}
                          </button>
                        )}
                        {cmd.vcsType === "git" && (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => void handleCommit(cmd, false)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                          >
                            <GitCommitHorizontal className="h-3.5 w-3.5" />
                            仅本地 Commit
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => setConfirmState({ type: "revert", cmd })}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/25"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          撤销本次改动
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Optional Push or Notify Linked Chat */}
                  {(cmd.status === "committed" || cmd.status === "completed") && (
                    <div className="mt-3 space-y-2">
                      {cmd.status === "committed" && cmd.vcsType === "git" && !cmd.pushed && (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void handlePush(cmd)}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                        >
                          <Upload className="h-3.5 w-3.5" />
                          推送本地提交到远端 (git push)
                        </button>
                      )}

                      {cmd.linkedChatId && !cmd.replySent && (
                        <div className="flex flex-col gap-2 rounded-lg border border-blue-200/70 bg-blue-50/40 p-3 sm:flex-row sm:items-center dark:border-blue-500/30 dark:bg-blue-500/10">
                          <input
                            value={replyVal}
                            onChange={(e) => {
                              dirtyReplyIdsRef.current.add(cmd.id);
                              setReplyTextMap((prev) => ({ ...prev, [cmd.id]: e.target.value }));
                            }}
                            placeholder={`输入要同步到「${cmd.linkedChatName}」的修复说明...`}
                            className="flex-1 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs outline-none dark:border-zinc-700 dark:bg-zinc-900"
                          />
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => void handleNotifyChat(cmd)}
                            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                          >
                            <MessageSquareShare className="h-3.5 w-3.5" />
                            同步结果到「{cmd.linkedChatName || "原会话"}」
                          </button>
                        </div>
                      )}

                      {cmd.replySent && cmd.linkedChatName && (
                        <div className="text-[11px] font-medium text-emerald-600">
                          ✅ 已以本人身份同步修复结果到「{cmd.linkedChatName}」
                        </div>
                      )}
                    </div>
                  )}

                  {/* Running / Failed Controls */}
                  {(cmd.status === "queued" || cmd.status === "running") && (
                    <div className="mt-3">
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleCancel(cmd)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                      >
                        <Square className="h-3 w-3" />
                        取消任务
                      </button>
                    </div>
                  )}

                  {(cmd.status === "failed" || cmd.status === "cancelled") && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleRetry(cmd)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        重新执行
                      </button>
                      {cmd.changedFiles.length > 0 && (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => setConfirmState({ type: "revert", cmd })}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:bg-rose-500/25"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          清理残留改动
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmState !== null}
        danger={confirmState?.type !== "commit-push"}
        title={
          confirmState?.type === "clear"
            ? "清空全部 /ai 任务历史？"
            : confirmState?.type === "commit-push"
              ? confirmState.cmd.vcsType === "svn"
                ? `确认 SVN Commit 任务 #${confirmState.cmd.id}？`
                : `确认 Commit 并 Push 任务 #${confirmState.cmd.id}？`
              : confirmState?.type === "revert"
                ? `确认撤销任务 #${confirmState.cmd.id} 的本地改动？`
                : ""
        }
        description={
          confirmState?.type === "clear"
            ? `将删除全部 ${counts?.total ?? commands.length} 条 /ai 任务记录，此操作不可撤销（不影响本地代码仓库）。`
            : confirmState?.type === "commit-push"
              ? `工程：${confirmState.cmd.projectName || "当前工程"}（${confirmState.cmd.changedFiles.length} 个改动文件）\n提交说明：${(commitMsgMap[confirmState.cmd.id] ?? confirmState.cmd.commitMessage).trim() || "(默认)"}\n确认后将直接提交并推送到远端仓库。`
              : confirmState?.type === "revert"
                ? `将还原或清理任务 #${confirmState.cmd.id} 涉及的 ${confirmState.cmd.changedFiles.length} 个本地改动文件，未提交修改将被丢弃。`
                : ""
        }
        confirmLabel={
          confirmState?.type === "clear"
            ? "确认清空"
            : confirmState?.type === "commit-push"
              ? confirmState.cmd.vcsType === "svn"
                ? "确认 SVN Commit"
                : "确认 Commit 并 Push"
              : "确认撤销改动"
        }
        busy={
          busy === "clear" ||
          (confirmState?.type === "commit-push" && busy === `commit-${confirmState.cmd.id}-push`) ||
          (confirmState?.type === "revert" && busy === `revert-${confirmState.cmd.id}`)
        }
        onCancel={() => setConfirmState(null)}
        onConfirm={() => {
          if (!confirmState) return;
          if (confirmState.type === "clear") void handleClear();
          else if (confirmState.type === "commit-push") void handleCommit(confirmState.cmd, true);
          else if (confirmState.type === "revert") void handleRevert(confirmState.cmd);
        }}
      />
    </div>
  );
}
