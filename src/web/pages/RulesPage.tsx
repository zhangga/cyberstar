import { useEffect, useState, type FormEvent } from "react";
import type { SafeAppConfig } from "../../shared/schemas.js";
import { api } from "../lib/api";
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
  const [whitelistOnly, setWhitelistOnly] = useState(false);
  const [whitelist, setWhitelist] = useState("");
  const [blacklist, setBlacklist] = useState("");
  const [urgentKeywords, setUrgentKeywords] = useState("");
  const [mutedKeywords, setMutedKeywords] = useState("");
  const [privacyMask, setPrivacyMask] = useState(false);
  const [quietEnabled, setQuietEnabled] = useState(false);
  const [quietStart, setQuietStart] = useState("23:00");
  const [quietEnd, setQuietEnd] = useState("08:00");
  const [dedupWindow, setDedupWindow] = useState(30);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!config) return;
    const f = config.filters;
    setWhitelistOnly(f.whitelistOnly);
    setWhitelist(f.whitelistSenders.join("\n"));
    setBlacklist(f.blacklistSenders.join("\n"));
    setUrgentKeywords(f.urgentKeywords.join("\n"));
    setMutedKeywords(f.mutedKeywords.join("\n"));
    setPrivacyMask(f.privacyMask);
    setQuietEnabled(f.quietHoursEnabled);
    setQuietStart(f.quietStart);
    setQuietEnd(f.quietEnd);
    setDedupWindow(f.dedupWindowSeconds);
  }, [config]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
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
      onToast("过滤与隐私规则已保存并生效", "ok");
      await onReload();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSave} className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">过滤与隐私规则</h1>
        <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
          先走确定性规则过滤，再按需交由 AI 研判；白名单与紧急关键词支持穿透免打扰时段。
        </p>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <div className="space-y-4 rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-base font-semibold">联系人与群组策略</h2>

          <div className="flex items-center justify-between gap-4 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
            <div>
              <div className="text-sm font-medium">仅转发白名单模式</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                开启后，只有命中白名单的联系人/群才会被转发，其余全部拦截。
              </div>
            </div>
            <Switch checked={whitelistOnly} onChange={setWhitelistOnly} />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium">
              白名单联系人 / 群名（每行一个，优先放行且跳过免打扰）
            </label>
            <textarea
              rows={4}
              value={whitelist}
              onChange={(e) => setWhitelist(e.target.value)}
              placeholder={"老板\n妈妈\n核心项目群"}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium">
              黑名单联系人 / 群名（每行一个，始终拦截）
            </label>
            <textarea
              rows={4}
              value={blacklist}
              onChange={(e) => setBlacklist(e.target.value)}
              placeholder={"外卖红包群\n订阅号消息"}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>
        </div>

        <div className="space-y-4 rounded-xl border border-zinc-200 bg-white p-5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-base font-semibold">关键词、隐私与免打扰</h2>

          <div>
            <label className="mb-1 block text-xs font-medium">
              紧急关键词（每行一个，命中直接标红高优放行）
            </label>
            <textarea
              rows={3}
              value={urgentKeywords}
              onChange={(e) => setUrgentKeywords(e.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium">
              屏蔽关键词（每行一个，过滤表情包/撤回等噪音）
            </label>
            <textarea
              rows={3}
              value={mutedKeywords}
              onChange={(e) => setMutedKeywords(e.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </div>

          <div className="flex items-center justify-between gap-4 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
            <div>
              <div className="text-sm font-medium">隐私脱敏模式</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                开启后，发往飞书的卡片不展示微信原文（仅显示发送人与 AI 摘要/脱敏提示），保护公司飞书隐私。
              </div>
            </div>
            <Switch checked={privacyMask} onChange={setPrivacyMask} />
          </div>

          <div className="flex items-center justify-between gap-4 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950">
            <div>
              <div className="text-sm font-medium">夜间免打扰时段</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                免打扰时段内仅白名单与紧急关键词会触发飞书提醒。
              </div>
            </div>
            <Switch checked={quietEnabled} onChange={setQuietEnabled} />
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium">免打扰开始</label>
              <input
                type="time"
                value={quietStart}
                onChange={(e) => setQuietStart(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">免打扰结束</label>
              <input
                type="time"
                value={quietEnd}
                onChange={(e) => setQuietEnd(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium">去重窗口（秒）</label>
              <input
                type="number"
                min={0}
                max={3600}
                value={dedupWindow}
                onChange={(e) => setDedupWindow(Number(e.target.value))}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-sm outline-none focus:border-blue-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between rounded-xl border border-zinc-200 bg-white px-5 py-3.5 shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
        <span className="text-xs text-zinc-500 dark:text-zinc-400">
          所有规则保存在本地 SQLite，保存后立即生效。
        </span>
        <button
          type="submit"
          disabled={saving}
          className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
        >
          {saving ? "保存中..." : "保存过滤规则"}
        </button>
      </div>
    </form>
  );
}
