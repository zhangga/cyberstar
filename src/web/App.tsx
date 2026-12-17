import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import type { EventRecord, OverviewResponse, SafeAppConfig } from "../shared/schemas.js";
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

function pathnameForTab(tab: NavTab): string {
  return tab === "overview" ? "/" : `/${tab}`;
}

interface ToastItem {
  id: number;
  msg: string;
  tone?: "ok" | "err";
}

export function App() {
  const [tab, setTabState] = useState<NavTab>(() => tabFromPathname(window.location.pathname));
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

  const setTab = useCallback((next: NavTab) => {
    setTabState(next);
    const targetPath = pathnameForTab(next);
    if (window.location.pathname !== targetPath) {
      window.history.pushState({ tab: next }, "", targetPath);
    }
  }, []);

  useEffect(() => {
    const onPopState = () => setTabState(tabFromPathname(window.location.pathname));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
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
    }, 3800);
  }, []);

  /**
   * Lightweight background refresh triggered by SSE — intentionally does NOT refetch `config`
   * so unsaved edits & typed secrets across config pages are NEVER wiped by incoming events.
   */
  const loadStatus = useCallback(async () => {
    try {
      const [ov, recent] = await Promise.all([
        api.getOverview(),
        api.listEvents({ limit: 6 }),
      ]);
      setOverview(ov);
      setRecentEvents(recent.items);
    } catch {
      // Avoid spamming error toasts on background SSE ticks
    }
  }, []);

  const loadAll = useCallback(async (): Promise<boolean> => {
    try {
      const [ov, cfg, recent] = await Promise.all([
        api.getOverview(),
        api.getConfig(),
        api.listEvents({ limit: 6 }),
      ]);
      setOverview(ov);
      setConfig(cfg);
      setRecentEvents(recent.items);
      return true;
    } catch (err) {
      pushToast(`加载失败：${err instanceof Error ? err.message : String(err)}`, "err");
      return false;
    }
  }, [pushToast]);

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
      setMemorySignal((n) => n + 1);
    });
    es.addEventListener("ai_command", () => {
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
      setTab("overview");
    }
  }, [uiMode, tab]);

  return (
    <div className="flex min-h-screen flex-col lg:flex-row">
      <Sidebar
        activeTab={tab}
        onSelectTab={setTab}
        uiMode={uiMode}
        platform={overview?.platform ?? ""}
        version={overview?.version ?? "0.1.0"}
        hostname={overview?.hostname ?? ""}
        sseConnected={sseConnected}
        dark={dark}
        onToggleDark={() => setDark((d) => !d)}
      />

      <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-7 lg:px-9">
        <ErrorBoundary resetKey={tab} onResetHome={() => setTab("overview")}>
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
                onReloadConfig={reloadApp}
                onNavigate={setTab}
                onToast={pushToast}
              />
            )}
            {tab === "copilot" && (
              <CopilotPage
                config={config}
                refreshSignal={copilotSignal}
                onReloadApp={reloadApp}
                onToast={pushToast}
              />
            )}
            {tab === "ai-commands" && (
              <AiCommandPage
                config={config}
                refreshSignal={aiCommandSignal}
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
            className={`max-w-sm rounded-lg px-4 py-2.5 text-sm font-medium shadow-lg ${
              t.tone === "ok"
                ? "bg-emerald-600 text-white"
                : t.tone === "err"
                  ? "bg-rose-600 text-white"
                  : "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
            }`}
          >
            {t.msg}
          </div>
        ))}
      </div>
    </div>
  );
}
