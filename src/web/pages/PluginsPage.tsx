import { lazy, useEffect, useState, type FormEvent } from "react";
import { RotateCw } from "lucide-react";
import type { OverviewResponse, SafeAppConfig } from "../../shared/schemas.js";
import { api } from "../lib/api";
import { Badge, STATUS_LABELS, Switch } from "../components/Badge";

const MeegoAgentPanel = lazy(() =>
  import("../components/MeegoAgentPanel").then(m => ({ default: m.MeegoAgentPanel })),
);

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

  const savedSeconds = config?.macWechat.pollIntervalSeconds;
  const savedBundles = config?.macWechat.bundleIds.join("\n");
  const savedPath = config?.macWechat.dbPathOverride;
  const dirty = config && (pollInterval !== savedSeconds || bundleIdsText !== savedBundles || dbPathOverride !== savedPath);
  useEffect(() => {
    if (savedSeconds === undefined || savedBundles === undefined || savedPath === undefined) return;
    setPollInterval(savedSeconds);
    setBundleIdsText(savedBundles);
    setDbPathOverride(savedPath);
  }, [savedSeconds, savedBundles, savedPath]);

  async function handleToggle(id: string, enabled: boolean) {
    try {
      await api.togglePlugin(id, enabled);
      onToast(`${plugins.find(p => p.id === id)?.name ?? id} 已${enabled ? "开启" : "关闭"}`, "ok");
      await onReload();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    }
  }

  async function handleRestart(id: string) {
    try {
      await api.restartPlugin(id);
      onToast(`${plugins.find(p => p.id === id)?.name ?? id} 已重启`, "ok");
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
  const showMac = overview?.platform === "darwin";
  const macPlugin = plugins.find(p => p.id === "mac_wechat");
  const enterprise = config?.extensions.bytedance;
  const visible = plugins.filter(p => (showMac || p.id !== "mac_wechat") && (enterprise || p.id !== "meego_agent"));
  useEffect(() => {
    function reveal() {
      if (location.hash !== "#mac-wechat") return;
      const block = document.getElementById("mac-wechat") as HTMLDetailsElement | null;
      if (!block) return;
      block.open = true;
      block.scrollIntoView({ block: "center" });
    }
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, [showMac]);

  return (
    <div className="space-y-4">
      <div>
        <h1>插件中心</h1>
        <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
          管理当前设备的后台服务。插件开关立即生效。{enterprise && "巡检参数需单独保存。"}
        </p>
      </div>

      <div className={`grid gap-4 ${visible.length > 1 ? "sm:grid-cols-2" : ""} ${visible.length > 2 ? "xl:grid-cols-3" : ""}`}>
        {visible.map((p) => {
          const isPlanned = p.maturity === "planned";
          return (
            <div
              key={p.id}
              className="surface flex flex-col p-4 [overflow-wrap:anywhere] sm:p-5"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold">{p.name}</h2>
                  <Badge tone={p.state}>{STATUS_LABELS[p.state] ?? p.state}</Badge>
                </div>
                <Switch
                  label={`启用${p.name}`}
                  checked={p.enabled}
                  disabled={isPlanned}
                  onChange={(next) => void handleToggle(p.id, next)}
                />
              </div>

              <p className="mt-3 flex-1 text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">
                {p.description}
              </p>

              <div className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
                <div>{p.statusMessage || "暂无运行记录"}</div>
                {p.lastHeartbeat && (
                  <div className="mt-0.5 text-[11px] text-zinc-400">
                    上次心跳　{new Date(p.lastHeartbeat).toLocaleString("zh-CN", { hour12: false })}
                  </div>
                )}
                {p.lastError && (
                  <div className="mt-0.5 text-rose-600 dark:text-rose-400">
                    异常：{p.lastError}
                  </div>
                )}
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 pt-3 dark:border-zinc-800">
                <div className="text-xs text-zinc-500">
                  <code>{p.id}</code>
                  <div className="mt-1">支持 {p.platforms.map(pl => ({ darwin: "macOS", windows: "Windows", linux: "Linux" })[pl] ?? pl).join("、")}</div>
                </div>
                {isPlanned ? (
                  <span className="text-xs text-zinc-400">架构已预留</span>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleRestart(p.id)}
                    aria-label={`重启${p.name}`}
                    className="secondary-action"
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

      {enterprise && <MeegoAgentPanel
        config={config}
        refreshSignal={meegoSignal}
        onReload={onReload}
        onToast={onToast}
      />}

      <details id="mac-wechat" key={String(showMac)} open={showMac} className="surface p-4 sm:p-5">
        <summary className="cursor-pointer text-sm font-semibold">Mac 微信通知监听{showMac ? "参数" : " · 仅适用于 macOS"}</summary>
        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
          {showMac ? "读取 macOS 通知中心的微信通知，需要完全磁盘访问权限。" : "当前设备不支持监听，可预先保存 macOS 参数，插件在此设备上保持待机。"}
        </p>
        {showMac && macDiag && <div className="mt-3 rounded-lg bg-zinc-50 p-3 text-sm dark:bg-zinc-950">
          <p className="font-medium">{!macDiag.readable ? "通知库不可读" : macDiag.wechatRegistered
            ? `通知库读取正常 · 最新记录 ID ${macDiag.maxRecId ?? 0}` : "通知库可读，正在等待首次微信通知"}</p>
          {macDiag.hint && <p className="mt-1 text-xs leading-relaxed">{macDiag.hint}</p>}
        </div>}
        {!showMac && macPlugin && <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <Switch label="启用 Mac 微信监听" checked={macPlugin.enabled} onChange={next => void handleToggle(macPlugin.id, next)} />
          在 macOS 上启用
          <button className="ml-auto inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs"
            onClick={() => void handleRestart(macPlugin.id)}><RotateCw className="size-3" />重启插件</button>
        </div>}

        <form data-dirty={!!dirty} onSubmit={handleSaveMacParams} className="mt-4">
          <fieldset className="min-w-0 space-y-4" disabled={!config || saving}>
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label htmlFor="mac-poll" className="mb-1 block text-sm font-medium">轮询间隔（秒）</label>
              <input id="mac-poll"
                type="number"
                min={0.5}
                max={300}
                step={0.5}
                value={pollInterval}
                onChange={(e) => setPollInterval(Number(e.target.value))}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label htmlFor="mac-bundles" className="mb-1 block text-sm font-medium">
                监听 Bundle ID（每行一个，默认 Mac 微信）
              </label>
              <textarea id="mac-bundles"
                rows={2}
                value={bundleIdsText}
                onChange={(e) => setBundleIdsText(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>

          <div>
            <label htmlFor="mac-path" className="mb-1 block text-sm font-medium">
              通知数据库路径覆盖（留空自动识别 macOS 15+ Sequoia 与旧版路径）
            </label>
            <input id="mac-path"
              type="text"
              value={dbPathOverride}
              onChange={(e) => setDbPathOverride(e.target.value)}
              placeholder="~/Library/Group Containers/group.com.apple.usernoted/db2/db"
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-xs outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="break-all text-xs text-zinc-500 dark:text-zinc-400">
              {showMac && macDiag?.dbPath && `当前检测路径：${macDiag.dbPath}`}
            </span>
            <button
              type="submit"
              disabled={saving || !dirty}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? "保存中..." : "保存并应用"}
            </button>
          </div>
          </fieldset>
        </form>
      </details>
    </div>
  );
}
