import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import type { EventRecord, OverviewResponse, SafeAppConfig } from "../shared/schemas.js";
import type { Workbench } from "../shared/workbench.js";
import { X } from "lucide-react";
import { api } from "./lib/api";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Sidebar, type NavTab } from "./components/Sidebar";

const OverviewPage = lazy(() =>
  import("./pages/OverviewPage").then((m) => ({ default: m.OverviewPage })),
);
const CopilotPage = lazy(() =>
  import("./pages/CopilotPage").then((m) => ({ default: m.CopilotPage })),
);
const AiCommandPage = lazy(() =>
  import("./pages/AiCommandPage").then((m) => ({ default: m.AiCommandPage })),
);
const MemoryPage = lazy(() =>
  import("./pages/MemoryPage").then((m) => ({ default: m.MemoryPage })),
);
const PluginsPage = lazy(() =>
  import("./pages/PluginsPage").then((m) => ({ default: m.PluginsPage })),
);
const RulesPage = lazy(() => import("./pages/RulesPage").then((m) => ({ default: m.RulesPage })));
const SettingsPage = lazy(() =>
  import("./pages/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);
const HistoryPage = lazy(() =>
  import("./pages/HistoryPage").then((m) => ({ default: m.HistoryPage })),
);

const VALID_TABS: ReadonlySet<NavTab> = new Set([
  "overview",
  "copilot",
  "ai-commands",
  "memory",
  "plugins",
  "rules",
  "settings",
  "history",
]);

function tabFromPathname(pathname: string): NavTab {
  const seg = pathname.replace(/^\/+|\/+$/g, "").split("/")[0] as NavTab;
  return VALID_TABS.has(seg) ? seg : "overview";
}

function hasChanges() {
  return Boolean(document.querySelector('main [data-dirty="true"]'));
}

interface ToastItem {
  id: number;
  msg: string;
  tone?: "ok" | "err";
}

export function App() {
  const [tab, setTabState] = useState<NavTab>(() => tabFromPathname(window.location.pathname));
  const [work, setWork] = useState<Workbench | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [config, setConfig] = useState<SafeAppConfig | null>(null);
  const [recentEvents, setRecentEvents] = useState<EventRecord[]>([]);
  const [sseConnected, setSseConnected] = useState(false);
  const [eventSignal, setEventSignal] = useState(0);
  const [copilotSignal, setCopilotSignal] = useState(0);
  const [memorySignal, setMemorySignal] = useState(0);
  const [aiCommandSignal, setAiCommandSignal] = useState(0);
  const [meegoSignal, setMeegoSignal] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [dark, setDark] = useState(() => {
    try {
      const saved = localStorage.getItem("cyberstar-theme");
      if (saved === "dark") return true;
      if (saved === "light") return false;
      return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
    } catch {
      return false;
    }
  });
  const hadDisconnectRef = useRef(false);

  const current = useRef(location.pathname + location.hash);
  const navigate = useCallback((target: string) => {
    if (location.pathname + location.hash === target) {
      window.scrollTo(0, 0);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      return;
    }
    if (hasChanges() && current.current.split("#")[0] !== target.split("#")[0] && !window.confirm("还有未保存的修改，确定离开吗？")) return;
    const previous = location.href;
    const next = tabFromPathname(target.split("#")[0]);
    const samePage = location.pathname === target.split("#")[0];
    window.history.pushState(null, "", target);
    current.current = target;
    setTabState(next);
    window.scrollTo(0, 0);
    if (samePage) window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: previous, newURL: location.href }));
  }, []);
  useEffect(() => {
    const onPopState = () => {
      if (hasChanges() && current.current.split("#")[0] !== location.pathname && !window.confirm("还有未保存的修改，确定离开吗？")) {
        history.pushState(null, "", current.current);
        return;
      }
      current.current = location.pathname + location.hash;
      setTabState(tabFromPathname(location.pathname));
    };
    const onHash = () => { current.current = location.pathname + location.hash; };
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (hasChanges()) { e.preventDefault(); e.returnValue = true; }
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHash);
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    try {
      localStorage.setItem("cyberstar-theme", dark ? "dark" : "light");
    } catch {
      // Ignore storage quota / private mode errors
    }
  }, [dark]);

  const pushToast = useCallback((msg: string, tone?: "ok" | "err") => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-4), { id, msg, tone }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, tone === "err" ? 10000 : 3800);
  }, []);

  const generation = useRef(0);
  const configGeneration = useRef(0);
  const lastApplied = useRef(0);
  const load = useCallback(async (withConfig: boolean) => {
    const revision = ++generation.current;
    if (withConfig) configGeneration.current = revision;
    try {
      const [ov, recent, dashboard, cfg] = await Promise.all([
        api.getOverview(), api.listEvents({ limit: 6 }), api.getWorkbench(),
        withConfig ? api.getConfig() : null,
      ]);
      // Background status requests must never invalidate a configuration refresh.
      if (cfg && revision === configGeneration.current) setConfig(cfg);
      if (revision > lastApplied.current) {
        lastApplied.current = revision;
        setOverview(ov);
        setRecentEvents(recent.items);
        setWork(dashboard);
        setLoadError(false);
      }
      return true;
    } catch (err) {
      if (revision === generation.current) setLoadError(true);
      if (withConfig) pushToast(`加载失败：${err instanceof Error ? err.message : String(err)}`, "err");
      return false;
    }
  }, [pushToast]);
  const loadAll = useCallback(() => load(true), [load]);
  // Coalesce progress events. Only explicit reloads touch configuration fields.
  const timer = useRef<number | null>(null);
  const loadStatus = useCallback(() => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => { timer.current = null; void load(false); }, 300);
  }, [load]);
  useEffect(() => {
    const interval = window.setInterval(() => { if (!document.hidden) loadStatus(); }, 60_000);
    window.addEventListener("focus", loadStatus);
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      clearInterval(interval);
      window.removeEventListener("focus", loadStatus);
    };
  }, [loadStatus]);

  const reloadApp = useCallback(async (): Promise<void> => {
    await loadAll();
  }, [loadAll]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const es = new EventSource("/api/events/stream");
    es.addEventListener("connected", () => {
      setSseConnected(true);
      if (hadDisconnectRef.current) {
        hadDisconnectRef.current = false;
        void loadStatus();
        setEventSignal((n) => n + 1);
        setCopilotSignal((n) => n + 1);
        setMemorySignal((n) => n + 1);
        setAiCommandSignal((n) => n + 1);
        setMeegoSignal((n) => n + 1);
      }
    });
    es.addEventListener("event", () => {
      void loadStatus();
      setEventSignal((n) => n + 1);
    });
    es.addEventListener("copilot", () => {
      void loadStatus();
      setCopilotSignal((n) => n + 1);
    });
    es.addEventListener("memory", () => {
      loadStatus();
      setMemorySignal((n) => n + 1);
    });
    es.addEventListener("ai_command", () => {
      loadStatus();
      setAiCommandSignal((n) => n + 1);
    });
    es.addEventListener("meego", () => {
      void loadStatus();
      setMeegoSignal((n) => n + 1);
    });
    es.onerror = () => {
      hadDisconnectRef.current = true;
      setSseConnected(false);
    };
    return () => es.close();
  }, [loadStatus]);

  const uiMode = config?.ui?.mode ?? "developer";

  useEffect(() => {
    if (uiMode === "standard" && tab === "ai-commands") {
      window.history.replaceState(null, "", "/");
      current.current = "/";
      setTabState("overview");
    }
  }, [uiMode, tab]);

  return (
    <div className="app-shell">
      <Sidebar
        activeTab={tab}
        onNavigate={navigate}
        work={work}
        uiMode={uiMode}
        platform={overview?.platform ?? ""}
        version={overview?.version ?? "0.1.0"}
        hostname={overview?.hostname ?? ""}
        sseConnected={sseConnected}
        dark={dark}
        onToggleDark={() => setDark((d) => !d)}
      />

      <main className="app-main">
        {loadError && <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-100 p-3 text-sm text-amber-900">
          状态更新失败，当前信息可能已过期。<button className="font-semibold underline" onClick={reloadApp}>重新加载</button>
        </div>}
        <ErrorBoundary resetKey={tab} onResetHome={() => navigate("/")}>
          <Suspense
            fallback={
              <div className="flex items-center justify-center py-20 text-sm text-zinc-400">
                页面加载中...
              </div>
            }
          >
            {tab === "overview" && (
              <OverviewPage
                overview={overview}
                config={config}
                recentEvents={recentEvents}
                onRefresh={loadAll}
                onNavigate={navigate}
                work={work}
                onToast={pushToast}
              />
            )}
            {tab === "copilot" && (
              <CopilotPage
                onNavigate={navigate}
                config={config}
                refreshSignal={copilotSignal}
                onReloadApp={reloadApp}
                onToast={pushToast}
              />
            )}
            {tab === "ai-commands" && config && uiMode === "developer" && (
              <AiCommandPage
                config={config}
                refreshSignal={aiCommandSignal}
                contextSignal={copilotSignal + memorySignal}
                onReloadApp={reloadApp}
                onToast={pushToast}
              />
            )}
            {tab === "memory" && (
              <MemoryPage
                config={config}
                refreshSignal={memorySignal}
                onReloadApp={reloadApp}
                onToast={pushToast}
              />
            )}
            {tab === "plugins" && (
              <PluginsPage
                overview={overview}
                config={config}
                meegoSignal={meegoSignal}
                onReload={reloadApp}
                onToast={pushToast}
              />
            )}
            {tab === "rules" && (
              <RulesPage config={config} onReload={reloadApp} onToast={pushToast} />
            )}
            {tab === "settings" && (
              <SettingsPage
                onNavigate={navigate}
                config={config}
                overview={overview}
                onReload={reloadApp}
                onToast={pushToast}
              />
            )}
            {tab === "history" && (
              <HistoryPage
                refreshSignal={eventSignal}
                onCleared={reloadApp}
                onToast={pushToast}
              />
            )}
          </Suspense>
        </ErrorBoundary>
      </main>

      <div
        role="status"
        aria-live="polite"
        className="fixed right-5 bottom-5 z-50 flex flex-col gap-2"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`flex max-w-[min(25rem,88vw)] items-start gap-3 rounded-lg px-4 py-2.5 text-sm font-medium shadow-lg ${
              t.tone === "ok"
                ? "bg-emerald-600 text-white"
                : t.tone === "err"
                  ? "bg-rose-600 text-white"
                  : "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
            }`}
          >
            <span className="break-all">{t.msg}</span>
            <button aria-label="关闭提醒" onClick={() => setToasts(prev => prev.filter(x => x.id !== t.id))}><X className="mt-0.5 size-4" /></button>
          </div>
        ))}
      </div>
    </div>
  );
}
