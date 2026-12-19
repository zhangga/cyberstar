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
const MattersPage = lazy(() =>
  import("./pages/MattersPage").then((m) => ({ default: m.MattersPage })),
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
  "matters",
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
  const [statusErrors, setStatusErrors] = useState<string[]>([]);
  const [configError, setConfigError] = useState(false);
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
  const configUnavailable = useRef(true);
  const configLoading = useRef(false);
  const onConfigSaved = useCallback((saved: SafeAppConfig) => {
    ++configGeneration.current;
    configUnavailable.current = false;
    configLoading.current = false;
    setConfig(saved);
    setConfigError(false);
  }, []);

  // A failed dashboard request must never keep a healthy settings page locked.
  const loadConfig = useCallback(async (afterSave = false) => {
    const revision = ++configGeneration.current;
    configLoading.current = true;
    try {
      const saved = await api.getConfig();
      if (revision !== configGeneration.current) return true;
      // A background refresh must not reset a plugin form or unmount the
      // developer task editor while a local draft is open.
      const page = tabFromPathname(location.pathname);
      if (!afterSave && hasChanges() &&
        (page === "plugins" || (page === "ai-commands" && saved.ui.mode === "standard"))) {
        configLoading.current = false;
        return true;
      }
      onConfigSaved(saved);
      return true;
    } catch {
      if (revision === configGeneration.current) {
        configUnavailable.current = true;
        configLoading.current = false;
        setConfigError(true);
      }
      return false;
    }
  }, [onConfigSaved]);

  const loadDashboard = useCallback(async () => {
    const revision = ++generation.current;
    const results = await Promise.allSettled([
      api.getOverview(), api.listEvents({ limit: 6 }), api.getWorkbench(),
    ]);
    const failures = results.flatMap((r, i) => r.status === "rejected" ? [["服务状态", "事件历史", "工作台"][i]] : []);
    if (revision === generation.current) {
      if (results[0].status === "fulfilled") setOverview(results[0].value);
      if (results[1].status === "fulfilled") setRecentEvents(results[1].value.items);
      if (results[2].status === "fulfilled") setWork(results[2].value);
      setStatusErrors(failures);
    }
    return failures.length === 0;
  }, []);
  const loadAll = useCallback(async () => {
    const [ok, ready] = await Promise.all([loadDashboard(), loadConfig()]);
    return ok && ready;
  }, [loadDashboard, loadConfig]);
  const timer = useRef<number | null>(null);
  const loadStatus = useCallback(() => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void loadDashboard();
      if (configUnavailable.current && !configLoading.current) void loadConfig();
    }, 300);
  }, [loadDashboard, loadConfig]);
  useEffect(() => {
    function onFocus() {
      loadStatus();
      if (!configLoading.current) void loadConfig();
    }
    const interval = window.setInterval(() => { if (!document.hidden) loadStatus(); }, 60_000);
    window.addEventListener("focus", onFocus);
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [loadStatus, loadConfig]);

  const reloadApp = useCallback(async (): Promise<void> => {
    void loadDashboard();
    if (!await loadConfig(true)) throw new Error("配置刷新失败，请重新加载并核对保存结果。");
  }, [loadDashboard, loadConfig]);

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
  const failedResources = configError ? ["本机配置", ...statusErrors] : statusErrors;
  const dashboardUnavailable = (!config && configError) || (!work && statusErrors.includes("工作台")) ||
    (!overview && statusErrors.includes("服务状态"));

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
        extensions={config?.extensions}
        platform={overview?.platform ?? ""}
        version={overview?.version ?? "0.1.0"}
        hostname={overview?.hostname ?? ""}
        sseConnected={sseConnected}
        dark={dark}
        onToggleDark={() => setDark((d) => !d)}
      />

      <main className="app-main">
        {failedResources.length > 0 && <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-100 p-3 text-sm text-amber-900">
          {failedResources.join("、")}更新失败，当前信息可能已过期。
          <button className="font-semibold underline" onClick={() => void loadAll()}>重新加载</button>
        </div>}
        <ErrorBoundary resetKey={tab} onResetHome={() => navigate("/")}>
          <Suspense
            fallback={
              <div className="flex items-center justify-center py-20 text-sm text-zinc-400">
                页面加载中...
              </div>
            }
          >
            {tab === "overview" && dashboardUnavailable && (
              <div className="surface p-6">
                <h1 className="text-xl font-semibold">工作台暂时不可用</h1>
                <p className="muted mt-2">可先从导航栏打开其他页面，稍后再重新加载。</p>
              </div>
            )}
            {tab === "overview" && !dashboardUnavailable && (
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
                onConfigSaved={onConfigSaved}
                config={config}
                refreshSignal={copilotSignal}
                onReloadApp={reloadApp}
                onToast={pushToast}
              />
            )}
            {tab === "ai-commands" && config && uiMode === "developer" && (
              <AiCommandPage
                config={config}
                onConfigSaved={onConfigSaved}
                refreshSignal={aiCommandSignal}
                contextSignal={copilotSignal + memorySignal}
                onReloadApp={reloadApp}
                onToast={pushToast}
              />
            )}
            {tab === "memory" && (
              <MemoryPage
                onNavigate={navigate}
                config={config}
                onConfigSaved={onConfigSaved}
                refreshSignal={memorySignal}
                onReloadApp={reloadApp}
                onToast={pushToast}
              />
            )}
            {tab === "matters" && (
              <MattersPage config={config} refreshSignal={memorySignal} onNavigate={navigate} onToast={pushToast} />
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
            {tab === "settings" && !(configError && !config) && (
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
