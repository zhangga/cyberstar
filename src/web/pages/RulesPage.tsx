import { useEffect, useState, type FormEvent } from "react";
import type { SafeAppConfig } from "../../shared/schemas.js";
import { api } from "../lib/api";
import { focusSetting } from "../lib/settingsSearch";
import { Switch } from "../components/Badge";

function splitLines(raw: string): string[] {
  return raw
    .split(/[\r\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function RulesPage({
  config,
  onReload,
  onToast,
}: {
  config: SafeAppConfig | null;
  onReload: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [saving, setSaving] = useState(false);
  const f = config?.filters;
  const saved = {
    whitelistOnly: f?.whitelistOnly ?? false,
    whitelist: f?.whitelistSenders.join("\n") ?? "",
    blacklist: f?.blacklistSenders.join("\n") ?? "",
    urgentKeywords: f?.urgentKeywords.join("\n") ?? "",
    mutedKeywords: f?.mutedKeywords.join("\n") ?? "",
    privacyMask: f?.privacyMask ?? false,
    quietEnabled: f?.quietHoursEnabled ?? false,
    quietStart: f?.quietStart ?? "23:00",
    quietEnd: f?.quietEnd ?? "08:00",
    dedupWindow: f?.dedupWindowSeconds ?? 30,
  };
  type Fields = typeof saved;
  // Overlay edited fields only, so retrying a status refresh cannot overwrite
  // the current draft or roll back unrelated server-side changes.
  const [changes, setChanges] = useState<Partial<Fields>>({});
  function edit<K extends keyof Fields>(key: K, value: Fields[K]) {
    setChanges(previous => {
      const next = { ...previous };
      if (saved[key] === value) delete next[key];
      else next[key] = value;
      return next;
    });
  }
  const values = { ...saved, ...changes };
  const { whitelistOnly, whitelist, blacklist, urgentKeywords, mutedKeywords,
    privacyMask, quietEnabled, quietStart, quietEnd, dedupWindow } = values;
  const dirty = (Object.keys(changes) as (keyof Fields)[]).some(key => values[key] !== saved[key]);

  const ready = !!config;
  useEffect(() => {
    if (!ready) return;
    function reveal() {
      const id = location.hash.slice(1);
      if (id.startsWith("rule-")) focusSetting(id);
    }
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, [ready]);

  const emptyWhitelist = whitelistOnly && !splitLines(whitelist).length;

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!dirty || saving) return;
    setSaving(true);
    try {
      await api.updateConfig({
        filters: {
          whitelistOnly,
          whitelistSenders: splitLines(whitelist),
          blacklistSenders: splitLines(blacklist),
          urgentKeywords: splitLines(urgentKeywords),
          mutedKeywords: splitLines(mutedKeywords),
          privacyMask,
          quietHoursEnabled: quietEnabled,
          quietStart: quietStart || "23:00",
          quietEnd: quietEnd || "08:00",
          dedupWindowSeconds: Number(dedupWindow) || 0,
        },
      });
      try { await onReload(); }
      catch { throw new Error("规则已保存，但页面未能刷新。请重新加载后核对。"); }
      setChanges({});
      onToast("过滤与隐私规则已保存并生效", "ok");
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form data-dirty={dirty} onSubmit={handleSave} className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">过滤与隐私</h1>
        <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
          这些规则仅控制微信通知转发与模拟演练。飞书副驾会参考紧急关键词，免打扰时段请在「巡检策略」单独设置。
        </p>
      </div>

      <fieldset disabled={saving || !config} className="grid min-w-0 gap-5 lg:grid-cols-2">
        <div className="space-y-4 rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-base font-semibold">联系人与群组策略</h2>

          <div data-setting-row className="flex items-center justify-between gap-4 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
            <div>
              <div className="text-sm font-medium">仅转发白名单模式</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                开启后仅转发白名单内的消息，黑名单优先拦截。
              </div>
            </div>
            <Switch id="rule-only" label="仅转发白名单" checked={whitelistOnly} onChange={v => edit("whitelistOnly", v)} />
          </div>

          <div>
            <label htmlFor="rule-allow" className="mb-1 block text-sm font-medium">
              白名单联系人 / 群名（每行一个，可跳过免打扰）
            </label>
            <textarea id="rule-allow"
              rows={4}
              value={whitelist}
              onChange={(e) => edit("whitelist", e.target.value)}
              placeholder={"老板\n妈妈\n核心项目群"}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>

          {emptyWhitelist && <p role="alert" className="text-sm text-amber-700 dark:text-amber-300">白名单为空，保存后将拦截全部微信通知。</p>}
          <div>
            <label htmlFor="rule-deny" className="mb-1 block text-sm font-medium">
              黑名单联系人 / 群名（每行一个，始终拦截）
            </label>
            <textarea id="rule-deny"
              rows={4}
              value={blacklist}
              onChange={(e) => edit("blacklist", e.target.value)}
              placeholder={"外卖红包群\n订阅号消息"}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
        </div>

        <div className="space-y-4 rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-base font-semibold">关键词、隐私与免打扰</h2>

          <div>
            <label htmlFor="rule-urgent" className="mb-1 block text-sm font-medium">
              紧急关键词（每行一个，提升提醒优先级）
            </label>
            <textarea id="rule-urgent"
              rows={3}
              value={urgentKeywords}
              onChange={(e) => edit("urgentKeywords", e.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>

          <div>
            <label htmlFor="rule-mute" className="mb-1 block text-sm font-medium">
              屏蔽关键词（每行一个，过滤表情包/撤回等噪音）
            </label>
            <textarea id="rule-mute"
              rows={3}
              value={mutedKeywords}
              onChange={(e) => edit("mutedKeywords", e.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>

          <div data-setting-row className="flex items-center justify-between gap-4 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
            <div>
              <div className="text-sm font-medium">隐私脱敏模式</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                隐藏飞书通知卡片中的微信原文。本机仍保留原文，启用 AI 研判后可能读取消息内容。
              </div>
            </div>
            <Switch id="rule-mask" label="隐私脱敏模式" checked={privacyMask} onChange={v => edit("privacyMask", v)} />
          </div>

          <div data-setting-row className="flex items-center justify-between gap-4 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
            <div>
              <div className="text-sm font-medium">夜间免打扰时段</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                {quietEnabled ? "夜间仅提醒白名单和允许转发的紧急消息。" : "可先保存时段，开启免打扰后生效。"}
              </div>
            </div>
            <Switch id="rule-quiet" label="夜间免打扰时段" checked={quietEnabled} onChange={v => edit("quietEnabled", v)} />
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="rule-start" className="mb-1 block text-sm font-medium">免打扰开始</label>
              <input id="rule-start"
                type="time" required
                value={quietStart}
                onChange={(e) => edit("quietStart", e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label htmlFor="rule-end" className="mb-1 block text-sm font-medium">免打扰结束</label>
              <input id="rule-end"
                type="time" required
                value={quietEnd}
                onChange={(e) => edit("quietEnd", e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label htmlFor="rule-dedup" className="mb-1 block text-sm font-medium">去重窗口（秒）</label>
              <input id="rule-dedup"
                type="number" required
                min={0}
                max={86400}
                value={dedupWindow}
                onChange={(e) => edit("dedupWindow", Number(e.target.value))}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>
        </div>
      </fieldset>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white px-5 py-3.5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <span className="text-xs text-zinc-500 dark:text-zinc-400">
          {dirty ? "有未保存的调整，保存后生效。" : "已保存到当前设备。"}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {dirty && <button type="button" disabled={saving} onClick={() => setChanges({})}
            className="rounded-lg border border-zinc-200 px-4 py-2 text-sm hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800">
            撤销修改
          </button>}
          <button
            type="submit"
            disabled={!config || saving || !dirty}
            className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {saving ? "保存中..." : "保存过滤规则"}
          </button>
        </div>
      </div>
    </form>
  );
}
