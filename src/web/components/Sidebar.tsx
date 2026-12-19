import { useEffect, useMemo, useRef, useState } from "react";
import {
  Blocks, Bot, Brain, History, House, Menu, Moon, PanelLeftClose, Radar,
  PanelLeftOpen, Search, Settings2, ShieldCheck, Sun, SquareTerminal, X, ArrowUpRight, Star,
} from "lucide-react";
import type { ExtensionConfig, UiMode } from "../../shared/schemas.js";
import type { Workbench } from "../../shared/workbench.js";
import { BrandIcon } from "./BrandIcon";
import { searchSettings } from "../lib/settingsSearch";

export type NavTab = "overview" | "copilot" | "ai-commands" | "memory" | "matters" | "plugins" | "rules" | "settings" | "history";

const navItems = [
  ["overview", "工作台", House],
  ["copilot", "飞书副驾", Bot],
  ["matters", "事项托管", Radar],
  ["memory", "数字记忆", Brain],
  ["ai-commands", "AI 任务", SquareTerminal],
  ["plugins", "插件中心", Blocks],
  ["history", "事件历史", History],
  ["rules", "过滤与隐私", ShieldCheck],
  ["settings", "设置", Settings2],
] as const;
const shortcuts = [
  ["新建托管事项", "/matters#new"], ["我在等谁", "/memory#commitments-theirs"], ["谁在等我", "/memory#commitments-mine"],
  ["新建记忆或待办", "/memory#add"], ["术语库", "/memory#terms"], ["查看承诺", "/memory#commitments"], ["联系人画像", "/memory#contacts"],
  ["记忆与回复策略", "/memory#samples"], ["巡检策略", "/copilot#strategy"],
  ["AI 能力与提示词", "/copilot#capabilities"], ["授权与发送通道", "/copilot#channels"],
  ["飞书应用与接收人", "/settings#feishu"], ["AI 模型与 API Key", "/settings#ai"],
  ["模式与数据备份", "/settings#general"],
  ["微信通知模拟器", "/#simulate"],
];
const pathFor = (id: NavTab) => id === "overview" ? "/" : "/" + id;
const favoritesKey = "cyberstar-favorites";
type Destination = { title: string; target: string; group: string; transient?: boolean };
function readFavorites(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(favoritesKey) ?? "[]");
    return Array.isArray(stored) ? [...new Set(stored.filter((s): s is string => typeof s === "string"))] : [];
  } catch { return []; }
}

export function Sidebar({ activeTab, onNavigate, uiMode, extensions, platform, version, hostname, sseConnected, dark, onToggleDark, work }: {
  activeTab: NavTab; onNavigate: (target: string) => void; uiMode: UiMode;
  extensions?: ExtensionConfig;
  platform: string; version: string; hostname: string; sseConnected: boolean;
  dark: boolean; onToggleDark: () => void; work: Workbench | null;
}) {
  const [compact, setCompact] = useState(() => {
    try { return localStorage.getItem("cyberstar-compact") === "yes"; }
    catch { return false; }
  });
  function toggleCompact() {
    setCompact(!compact);
    try { localStorage.setItem("cyberstar-compact", compact ? "no" : "yes"); }
    catch { /* Keep the selection for the current session. */ }
  }
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [favorites, setFavorites] = useState(readFavorites);
  const dialog = useRef<HTMLDialogElement>(null);
  const drawer = useRef<HTMLDialogElement>(null);
  const developer = uiMode === "developer";
  const items = navItems.filter(([id]) => developer || id !== "ai-commands");
  const counts: Partial<Record<NavTab, number>> = {
    matters: work?.matters?.attention,
    copilot: work?.counts.reply, memory: work?.counts.task, "ai-commands": work?.counts.command,
    plugins: extensions?.bytedance ? work?.counts.proposal : 0,
  };
  const pages: Destination[] = items.map(([id, title]) => ({ title, target: pathFor(id), group: "页面" }));
  const actions: Destination[] = [
    ...shortcuts,
    ...(extensions?.bytedance ? [["Meego 评论提案", "/plugins#proposals"]] : []),
    ...(developer ? [["本地代码工程", "/memory#projects"], ["新建 /ai 任务", "/ai-commands#new"], ["配置 /ai 策略", "/ai-commands#config"]] : []),
  ].map(([title, target]) => ({ title, target, group: "快捷入口" }));
  // Resolve only static routes visible in the current mode. Never store search text or queue content.
  const fields = useMemo(() => searchSettings("", uiMode, true, extensions), [uiMode, extensions]);
  const available = new Map([...fields, ...actions, ...pages].map(item => [item.target, item]));
  const pinned = favorites.flatMap(target => available.get(target) ?? []);
  const keyword = query.trim().toLowerCase();
  const exactName = keyword.replace(/\s/g, "");
  const favoritesOnly = ["收藏", "星标", "常用", "常用入口", "我的收藏"].includes(exactName);
  const destinations: Destination[] = [
    ...pages, ...actions,
    ...(work?.queue ?? []).filter(item => item.kind !== "proposal" || extensions?.bytedance).map(item => ({
      title: item.title + " · " + item.detail, target: itemTarget(item), group: "待处理", transient: true,
    })),
  ];
  const candidates: Destination[] = favoritesOnly ? pinned : keyword ? [
    ...[...pages, ...actions].filter(item => item.title.toLowerCase().replace(/\s/g, "") === exactName),
    ...searchSettings(keyword, uiMode, false, extensions),
    ...destinations.filter(item => item.title.toLowerCase().includes(keyword)),
  ] : [...pinned, ...destinations];
  const results = new Map<string, Destination>();
  for (const item of candidates) {
    if (!results.has(item.target)) results.set(item.target, item);
  }
  const links = [...results.values()];
  const activeIndex = Math.min(selected, links.length - 1);
  function toggleFavorite(target: string) {
    const next = favorites.includes(target) ? favorites.filter(p => p !== target) : [target, ...favorites];
    setFavorites(next);
    try { localStorage.setItem(favoritesKey, JSON.stringify(next)); }
    catch { /* Favorites still work for this session. */ }
    if (!keyword) setSelected(0);
  }
  function openSearch() {
    drawer.current?.close();
    setQuery("");
    setSelected(0);
    dialog.current?.showModal();
    dialog.current?.querySelector("#find-options")?.scrollTo(0, 0);
    dialog.current?.querySelector("input")?.focus();
  }
  function navigate(target: string) {
    dialog.current?.close();
    drawer.current?.close();
    onNavigate(target);
  }
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      openSearch();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (dialog.current?.open) dialog.current.querySelector('[data-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, query]);
  const theme = dark ? "切换浅色模式" : "切换深色模式";
  const platformName = platform === "darwin" ? "macOS" : platform === "windows" ? "Windows" : platform;
  const logo = <div className="brand"><BrandIcon className="size-9 shrink-0" /><span>CyberStar</span></div>;
  const toggle = <button type="button" className="icon-button" onClick={onToggleDark} title={theme} aria-label={theme}>{dark ? <Sun /> : <Moon />}</button>;
  const menu = <>
    <button type="button" onClick={openSearch} className="quick-find" title="快速查找 (Ctrl K)" aria-label="快速查找">
      <Search /><span>快速查找</span><kbd>{/Mac/.test(navigator.platform) ? "⌘" : "Ctrl"} K</kbd>
    </button>
    <nav aria-label="主导航">{items.map(([id, name, Icon]) => {
      const n = counts[id] ?? 0;
      return <div key={id}>
        {(id === "overview" || id === "plugins") && <div className="group-label">{id === "overview" ? "我的空间" : "管理"}</div>}
        <button type="button" aria-current={activeTab === id ? "page" : undefined} onClick={() => navigate(pathFor(id))}
          aria-label={name + (n ? "，待处理 " + n : "")} title={name + (n ? " · 待处理 " + n : "")}>
          <Icon /><span>{name}</span>{n > 0 && <b>{n > 99 ? "99+" : n}</b>}
        </button>
      </div>;
    })}
      {pinned.length > 0 && <div className="pinned-links">
        <div className="group-label">常用入口</div>
        {pinned.map(({ title, target }) =>
          <button type="button" key={target} onClick={() => navigate(target)} title={title}>
            <Star /><span className="truncate">{title}</span>
          </button>)}
      </div>}
    </nav>
    <div className="rail-foot">
      <div className="rail-status" title={hostname}><i className={sseConnected ? "online" : ""} /><span>{sseConnected ? "实时已连接" : "正在重连"}</span>{toggle}</div>
      <div className="version">{platformName}　v{version}</div>
    </div>
  </>;
  const closeLabel = compact ? "展开侧栏" : "收起侧栏";
  const activeLink = links[activeIndex];
  return <>
    <aside className={"rail" + (compact ? " compact" : "")}>
      <div className="flex items-center justify-between">{logo}
        <button type="button" title={closeLabel} aria-label={closeLabel} className="icon-button fold"
          onClick={toggleCompact}>
          {compact ? <PanelLeftOpen /> : <PanelLeftClose />}
        </button>
      </div>
      {menu}
    </aside>
    <header className="mobile-bar">
      <button className="icon-button" onClick={() => drawer.current?.showModal()} aria-label="打开导航"><Menu /></button>
      {logo}
      <button className="icon-button ml-auto" aria-label="快速查找" onClick={openSearch}><Search /></button>
      {toggle}
    </header>
    <dialog ref={drawer} aria-label="菜单" className="mobile-drawer" onClick={(e) => { if (e.target === drawer.current) drawer.current.close(); }}>
      <div className="rail drawer"><div className="flex items-center justify-between">{logo}<button className="icon-button" onClick={() => drawer.current?.close()} aria-label="关闭导航"><X /></button></div>{menu}</div>
    </dialog>
    <dialog className="find-dialog" ref={dialog} aria-label="快速查找" onClick={(e) => { if (e.target === dialog.current) dialog.current.close(); }}>
      <div className="rounded-2xl bg-white text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100">
        <div className="flex items-center gap-3 border-b border-zinc-200 p-4 dark:border-zinc-700">
          <Search className="size-5 text-zinc-500" />
          <input value={query} placeholder="查找页面、设置或待处理事项" aria-label="查找" className="min-w-0 flex-1 outline-none"
            type="search" aria-controls="find-options" aria-describedby="find-help"
            onChange={(e) => { setQuery(e.target.value); setSelected(0); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !links.length) return;
              if (e.key === "Enter") {
                // Cancel the browser's implicit submit before navigation focuses a form field.
                e.preventDefault();
                if (activeLink && !e.repeat) navigate(activeLink.target);
                return;
              }
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setSelected((activeIndex + (e.key === "ArrowUp" ? -1 : 1) + links.length) % links.length);
              }
            }} />
          <button className="icon-button" aria-label="关闭查找" onClick={() => dialog.current?.close()}><X /></button>
        </div>
        <div className="sr-only" role="status">{activeLink ? `共 ${links.length} 项，当前选择 ${activeLink.title}` : "没有匹配项"}</div>
        <div className="max-h-[55dvh] overflow-auto p-2" id="find-options">
          {links.map(({ title, target, group, transient }, i) => {
            const saved = favorites.includes(target);
            const label = (saved ? "取消常用 · " : "设为常用 · ") + title;
            return <div className="find-row" key={target} data-selected={activeIndex === i}>
              <button type="button" title={title} onClick={() => navigate(target)}>
                <ArrowUpRight className="size-4 shrink-0" /><span className="min-w-0">{title}</span><small>{group}</small>
              </button>
              {!transient && <button type="button" className="icon-button" title={label} aria-label={label} aria-pressed={saved}
                onClick={() => toggleFavorite(target)}><Star fill={saved ? "currentColor" : "none"} /></button>}
            </div>;
          })}
          {!links.length && <p className="p-5 text-center text-sm">
            {favoritesOnly ? "还没有收藏。查找页面或设置，点击右侧星标即可固定。" : "没有匹配项，请换一个关键词。"}
          </p>}
        </div>
        <p id="find-help" className="muted border-t border-zinc-200 px-4 py-3 dark:border-zinc-700">
          <span className="hidden sm:inline">↑ ↓ 选择　Enter 打开　·　</span>点星标将常用入口固定到侧栏和查找顶部
        </p>
      </div>
    </dialog>
  </>;
}

export function itemTarget(item: Workbench["queue"][number]) {
  switch (item.kind) {
    case "reply": return "/copilot#draft-" + item.id;
    case "task": return "/memory#task-" + item.id;
    case "command": return "/ai-commands#command-" + item.id;
    case "proposal": return "/plugins#proposal-" + item.id;
  }
}
