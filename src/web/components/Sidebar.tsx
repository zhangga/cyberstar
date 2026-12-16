import {
  Activity,
  Bot,
  Brain,
  History,
  LayoutGrid,
  Moon,
  Settings,
  ShieldCheck,
  Sun,
  Terminal,
} from "lucide-react";
import type { UiMode } from "../../shared/schemas.js";
import { Badge } from "./Badge";
import { BrandIcon } from "./BrandIcon";

export type NavTab =
  | "overview"
  | "copilot"
  | "ai-commands"
  | "memory"
  | "plugins"
  | "rules"
  | "settings"
  | "history";

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  icon: typeof Activity;
  developerOnly?: boolean;
}> = [
  { id: "overview", label: "总览与联调", icon: Activity },
  { id: "copilot", label: "飞书 AI 副驾", icon: Bot },
  { id: "ai-commands", label: "/ai 代码助手", icon: Terminal, developerOnly: true },
  { id: "memory", label: "数字记忆", icon: Brain },
  { id: "plugins", label: "插件中心", icon: LayoutGrid },
  { id: "rules", label: "过滤与隐私规则", icon: ShieldCheck },
  { id: "settings", label: "飞书与 AI 配置", icon: Settings },
  { id: "history", label: "事件历史", icon: History },
];

export function Sidebar({
  activeTab,
  onSelectTab,
  uiMode = "developer",
  platform,
  version,
  hostname,
  sseConnected,
  dark,
  onToggleDark,
}: {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  uiMode?: UiMode;
  platform: string;
  version: string;
  hostname: string;
  sseConnected: boolean;
  dark: boolean;
  onToggleDark: () => void;
}) {
  const platLabel =
    platform === "darwin" ? "macOS" : platform === "windows" ? "Windows" : platform || "...";
  const visibleItems = NAV_ITEMS.filter((item) => uiMode === "developer" || !item.developerOnly);

  return (
    <aside className="flex w-full shrink-0 flex-col border-b border-zinc-200 bg-white px-4 py-5 dark:border-zinc-800 dark:bg-zinc-900 lg:sticky lg:top-0 lg:h-screen lg:w-64 lg:border-r lg:border-b-0">
      <div className="flex items-center justify-between gap-3 px-2">
        <div className="flex items-center gap-3">
          <BrandIcon className="h-9 w-9 shrink-0 rounded-xl shadow-xs ring-1 ring-black/5 dark:ring-white/10" />
          <div>
            <div className="text-base font-bold tracking-tight">CyberStar</div>
            <div className="text-xs text-zinc-500 dark:text-zinc-400">
              个人数字星体 v{version || "0.1.0"}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onToggleDark}
          aria-label={dark ? "切换浅色模式" : "切换深色模式"}
          title={dark ? "切换浅色模式" : "切换深色模式"}
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-200 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 lg:hidden"
        >
          {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
      </div>

      <div className="mt-4 flex flex-wrap gap-1.5 px-2">
        <Badge tone="neutral">运行于 {platLabel}</Badge>
        <Badge tone={sseConnected ? "live" : "standby"}>
          ● {sseConnected ? "实时已连" : "重连中"}
        </Badge>
      </div>

      <nav aria-label="主导航" className="mt-5 flex flex-1 flex-row gap-1 overflow-x-auto lg:flex-col">
        {visibleItems.map(({ id, label, icon: Icon }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onSelectTab(id)}
              className={`flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors ${
                active
                  ? "bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400"
                  : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>

      <div className="mt-4 hidden border-t border-zinc-200 pt-3 dark:border-zinc-800 lg:block">
        <button
          type="button"
          onClick={onToggleDark}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
        >
          {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          <span>{dark ? "切换浅色模式" : "切换深色模式"}</span>
        </button>
        {hostname && (
          <div className="mt-2 truncate px-2.5 text-[11px] text-zinc-400 dark:text-zinc-500">
            主机：{hostname}
          </div>
        )}
      </div>
    </aside>
  );
}
