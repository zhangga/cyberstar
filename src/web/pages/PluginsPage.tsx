import { useEffect, useState, type FormEvent } from "react";
import { RotateCw } from "lucide-react";
import type { OverviewResponse, SafeAppConfig } from "../../shared/schemas.js";
import { api } from "../lib/api";
import { Badge, STATUS_LABELS, Switch } from "../components/Badge";
import { MeegoAgentPanel } from "../components/MeegoAgentPanel";

export function PluginsPage({
  overview,
  config,
  meegoSignal = 0,
  onReload,
  onToast,
}: {
  overview: OverviewResponse | null;
  config: SafeAppConfig | null;
  meegoSignal?: number;
  onReload: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [pollInterval, setPollInterval] = useState(2);
  const [bundleIdsText, setBundleIdsText] = useState("com.tencent.xinWeChat");
  const [dbPathOverride, setDbPathOverride] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!config) return;
    setPollInterval(config.macWechat.pollIntervalSeconds);
    setBundleIdsText(config.macWechat.bundleIds.join("\n"));
    setDbPathOverride(config.macWechat.dbPathOverride);
  }, [config]);

  async function handleToggle(id: string, enabled: boolean) {
    try {
      await api.togglePlugin(id, enabled);
      onToast(`插件 ${id} 已${enabled ? "开启" : "关闭"}`, "ok");
      await onReload();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    }
  }

  async function handleRestart(id: string) {
    try {
      await api.restartPlugin(id);
      onToast(`插件 ${id} 已重启`, "ok");
      await onReload();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    }
  }

  async function handleSaveMacParams(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const bundleIds = bundleIdsText
        .split(/[\r\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await api.updateConfig({
        macWechat: {
          pollIntervalSeconds: Number(pollInterval) || 2,
          bundleIds,
          dbPathOverride: dbPathOverride.trim(),
        },
      });
      onToast("Mac 微信监听参数已保存并应用", "ok");
      await onReload();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setSaving(false);
    }
  }

  const plugins = overview?.plugins ?? [];
  const macDiag = overview?.macDiagnostics;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">插件中心</h1>
        <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
          模块化插件注册表：包含 Mac 微信通知监听、飞书消息 AI 副驾与 Meego 主动式分析 Agent。
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        {plugins.map((p) => {
          const isPlanned = p.maturity === "planned";
          return (
            <div
              key={p.id}
              className="flex flex-col rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold">{p.name}</h2>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <Badge tone={p.state}>{STATUS_LABELS[p.state] ?? p.state}</Badge>
                    {p.platforms.map((pl) => (
                      <Badge key={pl} tone="neutral">
                        {pl === "darwin" ? "macOS" : pl}
                      </Badge>
                    ))}
                  </div>
                </div>
                <Switch
                  checked={p.enabled}
                  disabled={isPlanned}
                  onChange={(next) => void handleToggle(p.id, next)}
                />
              </div>

              <p className="mt-3 flex-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                {p.description}
              </p>

              <div className="mt-3 rounded-lg bg-zinc-50 p-2.5 text-xs text-zinc-600 dark:bg-zinc-950 dark:text-zinc-400">
                <div>状态：{p.statusMessage || "-"}</div>
                {p.lastHeartbeat && (
                  <div className="mt-0.5 text-[11px] text-zinc-400">
                    心跳：{new Date(p.lastHeartbeat).toLocaleString("zh-CN", { hour12: false })}
                  </div>
                )}
                {p.lastError && (
                  <div className="mt-0.5 text-rose-600 dark:text-rose-400">
                    异常：{p.lastError}
                  </div>
                )}
              </div>

              <div className="mt-3 flex items-center justify-between border-t border-zinc-100 pt-3 dark:border-zinc-800">
                <code className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                  {p.id}
                </code>
                {isPlanned ? (
                  <span className="text-xs text-zinc-400">架构已预留</span>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleRestart(p.id)}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    <RotateCw className="h-3 w-3" />
                    重启
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <MeegoAgentPanel
        config={config}
        refreshSignal={meegoSignal}
        onReload={onReload}
        onToast={onToast}
      />

      <div className="rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="text-base font-semibold">Mac 微信通知监听参数</h2>
        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
          使用 Node 22 内置只读 SQLite + 纯 JS `bplist-parser` 读取 macOS 通知中心数据库，WAL 安全且不注入微信。
        </p>

        <form onSubmit={handleSaveMacParams} className="mt-4 space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium">轮询间隔（秒）</label>
              <input
                type="number"
                min={0.5}
                max={60}
                step={0.5}
                value={pollInterval}
                onChange={(e) => setPollInterval(Number(e.target.value))}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">
                监听 Bundle ID（每行一个，默认 Mac 微信）
              </label>
              <textarea
                rows={2}
                value={bundleIdsText}
                onChange={(e) => setBundleIdsText(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium">
              通知数据库路径覆盖（留空自动识别 macOS 15+ Sequoia 与旧版路径）
            </label>
            <input
              type="text"
              value={dbPathOverride}
              onChange={(e) => setDbPathOverride(e.target.value)}
              placeholder="~/Library/Group Containers/group.com.apple.usernoted/db2/db"
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-zinc-500 dark:text-zinc-400">
              {macDiag?.dbPath ? `当前检测路径：${macDiag.dbPath}` : macDiag?.hint}
            </span>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? "保存中..." : "保存并应用"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
