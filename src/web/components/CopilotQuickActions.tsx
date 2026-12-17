import { useState } from "react";
import { Check, RotateCcw, SlidersHorizontal, WandSparkles } from "lucide-react";
import { FEISHU_REACTION_PRESETS, getFeishuReactionPreset } from "../../shared/reactions.js";
import type { CopilotRewriteStyle } from "../../shared/schemas.js";

const storageKey = "cyberstar.copilot.quickActions.v1";
const defaults = ["Get", "THUMBSUP", "concise"];
const limit = 4;
const styles = [
  ["concise", "更简短"],
  ["polite", "更委婉"],
  ["defer", "稍后处理"],
] as const;
const reactions = FEISHU_REACTION_PRESETS.filter((p) =>
  ["Get", "THUMBSUP", "OK", "OnIt", "THANKS", "APPLAUSE", "DONE", "OneSecond"].includes(p.emojiType),
);

const options = [
  ...reactions.map((p) => [p.emojiType, p.emoji + " " + p.label] as const),
  ...styles,
  ["refine", "继续追问"] as const,
];

function readPinned() {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (
      Array.isArray(stored) &&
      stored.length <= limit &&
      stored.every((id) => options.some(([key]) => key === id))
    ) {
      return [...new Set<string>(stored)];
    }
  } catch {
    // Browser storage may be disabled.
  }
  return defaults;
}

export function useDraftShortcuts() {
  const [pinned, setPinned] = useState(readPinned);
  const [expanded, setExpanded] = useState(false);
  const [temporary, setTemporary] = useState(false);

  function save(next: string[]) {
    setPinned(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  }

  return {
    pinned,
    trigger: (
      <button
        type="button"
        id="copilot-actionShortcuts"
        aria-expanded={expanded}
        aria-label="设置草稿快捷操作"
        title="设置草稿快捷操作"
        onClick={() => setExpanded(!expanded)}
        className={`inline-flex size-9 items-center justify-center gap-1.5 rounded-lg border text-xs font-medium xl:w-auto xl:px-3 ${expanded ? "border-blue-300 bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-200" : "border-zinc-200 bg-white text-zinc-600 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"}`}
      >
        <SlidersHorizontal className="size-4" />
        <span className="hidden xl:inline">快捷操作</span>
      </button>
    ),
    editor: expanded && (
      <section
        aria-label="设置草稿快捷操作"
        className="space-y-3 rounded-xl border border-zinc-200 bg-white p-4 text-sm dark:border-zinc-700 dark:bg-zinc-900"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">
            固定到每条草稿 · {pinned.length}/{limit}
          </h2>
          <div className="flex items-center gap-4">
            <button
              type="button"
              className="inline-flex items-center gap-1 text-xs text-zinc-500 dark:text-zinc-400"
              onClick={() => save(defaults)}
            >
              <RotateCcw className="size-3.5" />
              恢复默认
            </button>
            <button
              type="button"
              className="font-medium text-blue-600 dark:text-blue-400"
              onClick={() => setExpanded(false)}
            >
              完成
            </button>
          </div>
        </div>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          {temporary
            ? "浏览器限制了本地存储，本次选择仅在当前页面有效。"
            : "最多选择 4 项，自动保存在当前浏览器。取消固定后仍可从「更多操作」使用。"}
        </p>
        <div className="flex flex-wrap gap-2">
          {options.map(([id, label]) => {
            const selected = pinned.includes(id);
            return (
              <button
                key={id}
                type="button"
                aria-pressed={selected}
                disabled={!selected && pinned.length >= limit}
                onClick={() => save(selected ? pinned.filter((k) => k !== id) : [...pinned, id])}
                className={`inline-flex min-h-9 items-center gap-1 rounded-lg border px-3 text-xs disabled:opacity-50 ${selected ? "border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-600 dark:bg-blue-500/10 dark:text-blue-200" : "border-zinc-200 dark:border-zinc-700"}`}
              >
                {selected && <Check className="size-3.5" />}
                {label}
              </button>
            );
          })}
        </div>
      </section>
    ),
  };
}

const action =
  "inline-flex min-h-9 items-center justify-center gap-1 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-xs font-medium text-zinc-700 sm:px-2.5 hover:border-blue-300 hover:text-blue-600 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:text-blue-300";

export function DraftShortcuts({
  pinned,
  more,
  suggested,
  simulated,
  busy,
  onReact,
  onRewrite,
  onRefine,
}: {
  pinned: string[];
  more: boolean;
  suggested?: string;
  simulated: boolean;
  busy: boolean;
  onReact: (emojiType: string) => void;
  onRewrite: (style: CopilotRewriteStyle) => void;
  onRefine: () => void;
}) {
  const recommended = getFeishuReactionPreset(suggested || "");
  const visible = (id: string) => (more ? !pinned.includes(id) : pinned.includes(id));
  const all =
    more && recommended
      ? [recommended, ...reactions.filter((r) => r.emojiType !== recommended.emojiType)]
      : reactions;
  const choices = all.filter((r) => visible(r.emojiType));
  const rewrites = styles.filter(([id]) => visible(id));
  const refine = !more && pinned.includes("refine");
  if (!choices.length && !rewrites.length && !refine) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-2 sm:gap-x-4">
      {choices.length > 0 && (
        <div role="group" aria-label="回复表情" className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs text-zinc-500 dark:text-zinc-400">
            {simulated ? "演练表情" : "发送表情"}
          </span>
          {choices.map((p) => {
            const rec = p.emojiType === recommended?.emojiType;
            return (
              <button
                key={p.emojiType}
                disabled={busy}
                type="button"
                title={p.usage + (rec ? "（推荐）" : "")}
                aria-label={(simulated ? "演练表情 " : "发送表情 ") + p.label}
                onClick={() => onReact(p.emojiType)}
                className={action + (rec ? " ring-1 ring-emerald-400/80" : "")}
              >
                <span aria-hidden="true">{p.emoji}</span>
                {rec && more ? "推荐 · " : ""}
                {p.label}
              </button>
            );
          })}
        </div>
      )}
      {(rewrites.length > 0 || refine) && (
        <div role="group" aria-label="改写草稿" className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 inline-flex items-center gap-1 text-xs text-zinc-500 dark:text-zinc-400">
            <WandSparkles className="hidden size-3.5 sm:block" /> 改写
          </span>
          {rewrites.map(([id, label]) => (
            <button
              key={id}
              disabled={busy}
              type="button"
              title="改写草稿并更新卡片"
              onClick={() => onRewrite(id)}
              className={action}
            >
              {label}
            </button>
          ))}
          {refine && (
            <button disabled={busy} type="button" onClick={onRefine} className={action}>
              继续追问
            </button>
          )}
        </div>
      )}
    </div>
  );
}
