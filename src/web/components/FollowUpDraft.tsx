import { Copy } from "lucide-react";
import { useRef, useState } from "react";

export function FollowUpDraft({ initial, label, onToast, onClose }: {
  initial: string;
  label: string;
  onToast: (msg: string, tone: "ok" | "err") => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const input = useRef<HTMLTextAreaElement>(null);
  const modified = text !== saved;
  async function copy() {
    try {
      await navigator.clipboard.writeText(text.trim());
      setSaved(text);
      onToast("已复制草稿，未发送", "ok");
    } catch {
      input.current?.select();
      onToast("无法访问剪贴板，请手动复制选中的草稿", "err");
    }
  }
  return <div className="basis-full space-y-2 rounded-lg bg-zinc-50 p-3 text-xs dark:bg-zinc-800" data-dirty={modified}>
    <label className="block font-medium">
      {label}
      <textarea ref={input} autoFocus rows={3} value={text} onChange={e => setText(e.target.value)}
        className="mt-2 block w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm font-normal dark:border-zinc-600 dark:bg-zinc-900" />
    </label>
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" disabled={!text.trim()} onClick={() => void copy()}
        className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 font-medium text-white disabled:opacity-50">
        <Copy className="size-3.5" />复制草稿
      </button>
      <button type="button" onClick={() => { if (!modified || window.confirm("放弃尚未复制的修改吗？")) onClose(); }}>收起</button>
      <span className="text-zinc-500 dark:text-zinc-400">仅在本机起草，不会自动发送</span>
    </div>
  </div>;
}
