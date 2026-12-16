import { useCallback, useEffect, useRef, useState } from "react";
import type { EventRecord, OverviewResponse, SafeAppConfig } from "../shared/schemas.js";
import { api } from "./lib/api";
import { Sidebar, type NavTab } from "./components/Sidebar";
import { OverviewPage } from "./pages/OverviewPage";
import { CopilotPage } from "./pages/CopilotPage";
import { AiCommandPage } from "./pages/AiCommandPage";
import { MemoryPage } from "./pages/MemoryPage";
import { PluginsPage } from "./pages/PluginsPage";
import { RulesPage } from "./pages/RulesPage";
import { SettingsPage } from "./pages/SettingsPage";
import { HistoryPage } from "./pages/HistoryPage";

interface ToastItem {
  id: number;
  msg: string;
  tone?: "ok" | "err";
}

export function App() {
  const [tab, setTab] = useState<NavTab>("overview");
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [config, setConfig] = useState<SafeAppConfig | null>(null);
  const [recentEvents, setRecentEvents] = useState<EventRecord[]>([]);
  const [sseConnected, setSseConnected] = useState(false);
  const [eventSignal, setEventSignal] = useState(0);
  const [copilotSignal, setCopilotSignal] = useState(0);
  const [memorySignal, setMemorySignal] = useState(0);
  const [aiCommandSignal, setAiCommandSignal] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [dark, setDark] = useState(() => {
    try {
      return localStorage.getItem("cyberstar-theme") === "dark";
    } catch {
      return false;
    }
  });
  const hadDisconnectRef = useRef(false);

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

  const loadAll = useCallback(async () => {
    try {
      const [ov, cfg, recent] = await Promise.all([
        api.getOverview(),
        api.getConfig(),
        api.listEvents({ limit: 6 }),
      ]);
      setOverview(ov);
      setConfig(cfg);
      setRecentEvents(recent.items);
    } catch (err) {
      pushToast(`加载失败：${err instanceof Error ? err.message : String(err)}`, "err");
    }
  }, [pushToast]);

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
    es.onerror = () => {
      hadDisconnectRef.current = true;
      setSseConnected(false);
    };
    return () => es.close();
  }, [loadStatus]);

  return (
    <div className="flex min-h-screen flex-col lg:flex-row">
      <Sidebar
        activeTab={tab}
        onSelectTab={setTab}
        platform={overview?.platform ?? ""}
        version={overview?.version ?? "0.1.0"}
        hostname={overview?.hostname ?? ""}
        sseConnected={sseConnected}
        dark={dark}
        onToggleDark={() => setDark((d) => !d)}
      />

      <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-7 lg:px-9">
        {tab === "overview" && (
          <OverviewPage
            overview={overview}
            recentEvents={recentEvents}
            onRefresh={loadAll}
            onNavigate={setTab}
            onToast={pushToast}
          />
        )}
        {tab === "copilot" && (
          <CopilotPage
            config={config}
            refreshSignal={copilotSignal}
            onReloadApp={loadAll}
            onToast={pushToast}
          />
        )}
        {tab === "ai-commands" && (
          <AiCommandPage
            config={config}
            refreshSignal={aiCommandSignal}
            onReloadApp={loadAll}
            onToast={pushToast}
          />
        )}
        {tab === "memory" && (
          <MemoryPage
            config={config}
            refreshSignal={memorySignal}
            onReloadApp={loadAll}
            onToast={pushToast}
          />
        )}
        {tab === "plugins" && (
          <PluginsPage
            overview={overview}
            config={config}
            onReload={loadAll}
            onToast={pushToast}
          />
        )}
        {tab === "rules" && (
          <RulesPage config={config} onReload={loadAll} onToast={pushToast} />
        )}
        {tab === "settings" && (
          <SettingsPage config={config} onReload={loadAll} onToast={pushToast} />
        )}
        {tab === "history" && (
          <HistoryPage
            refreshSignal={eventSignal}
            onCleared={loadAll}
            onToast={pushToast}
          />
        )}
      </main>

      <div className="fixed right-5 bottom-5 z-50 flex flex-col gap-2">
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
