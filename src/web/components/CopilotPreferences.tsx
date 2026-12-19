import { useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { Check, Clock3, MessageSquareText, Plus, SlidersHorizontal, Sparkles, X } from "lucide-react";
import {
  DEFAULT_AI_GENERATED_TAG,
  type FeishuCopilotConfig,
  type SafeAppConfig,
} from "../../shared/schemas.js";
import { api } from "../lib/api";

import {
  numbers,
  preparePreferences,
  preferenceSections,
  type Patch,
  type PreferenceSection,
} from "./copilotPreferenceValidation";
import { ConfirmDialog } from "./ConfirmDialog";
type KeysOf<T> = {
  [K in keyof FeishuCopilotConfig]: FeishuCopilotConfig[K] extends T ? K : never;
}[keyof FeishuCopilotConfig];

// In-memory edits survive navigation without writing prompts or local addresses to disk.
const unsaved = new Map<PreferenceSection, Patch>();
export function hasCopilotChanges(section: PreferenceSection) {
  return unsaved.has(section);
}

// Saving outlives a page switch, just like the pending changes themselves.
let saving = false;
const subscribers = new Set<() => void>();
function subscribe(notify: () => void) {
  subscribers.add(notify);
  return () => subscribers.delete(notify);
}
function setSaving(value: boolean) {
  saving = value;
  subscribers.forEach((notify) => notify());
}
export function useCopilotSaving() {
  return useSyncExternalStore(subscribe, () => saving);
}

const panel =
  "min-w-0 rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900";
const field =
  "block w-full min-w-0 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm font-normal focus:border-blue-500 disabled:opacity-55 dark:border-zinc-700 dark:bg-zinc-950";
const group = "grid gap-4 sm:grid-cols-2";
const checkGrid = "grid gap-x-6 gap-y-4 sm:grid-cols-2";
const secondary = "text-xs leading-relaxed text-zinc-500 dark:text-zinc-400";

function Field({ title, children }: { title: string; children: ReactNode }) {
  return (
    <label className="block min-w-0 space-y-1.5 text-sm font-medium">
      <span>{title}</span>
      {children}
    </label>
  );
}

export function CopilotPreferences({
  section,
  saved,
  busy,
  onConfigSaved,
  onUnsavedChange,
  navigate,
  reload,
  onToast,
}: {
  section: PreferenceSection | "inbox";
  navigate: (hash: string) => void;
  saved: FeishuCopilotConfig;
  busy: string | null;
  onConfigSaved?: (config: SafeAppConfig) => void;
  onUnsavedChange: () => void;
  reload: () => Promise<void>;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [error, setError] = useState("");
  const [showValidation, setShowValidation] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState<PreferenceSection | "all" | null>(null);
  const patch = section === "inbox" ? {} : (unsaved.get(section) ?? {});
  const c = { ...saved, ...patch };
  const dirty = unsaved.size > 0;
  const times = c.digestTimes ?? ["12:00", "18:00"];
  const fixed = c.digestSchedule === "fixed";
  const priorityOnly = c.notificationMode === "priority";
  const usesDigest = c.lowUrgencyDigestEnabled || c.notificationMode !== "standard" || c.quietHoursEnabled;
  const { payload, issues } = preparePreferences(unsaved);
  const firstIssue = showValidation ? issues[0] : undefined;
  const changedSections = [...unsaved.keys()].map((id) => preferenceSections[id]).join("、");

  function invalid(key: keyof Patch) {
    return issues.some((issue) => issue.key === key);
  }

  function attrs(key: keyof Patch, index?: number) {
    const issue = showValidation && issues.find((item) => item.key === key && item.index === index);
    const id = index === undefined ? key : key + "-" + index;
    return {
      id: "copilot-" + id,
      "aria-invalid": issue ? true : undefined,
      "aria-describedby": issue && issue === firstIssue ? "copilot-issue" : undefined,
    };
  }

  function locateIssue() {
    const issue = issues[0];
    if (issue)
      navigate(issue.section + "/" + issue.key + (issue.index === undefined ? "" : "-" + issue.index));
  }

  function replace(next: Patch) {
    if (section === "inbox" || saving) return;
    if (Object.keys(next).length) unsaved.set(section, next);
    else unsaved.delete(section);
    onUnsavedChange();
    setError("");
  }

  function reset() {
    if (saving || !confirmUndo) return;
    if (confirmUndo === "all") unsaved.clear();
    else unsaved.delete(confirmUndo);
    setError("");
    setShowValidation(false);
    setConfirmUndo(null);
    onUnsavedChange();
  }

  function change(next: Patch) {
    const updated = { ...patch, ...next };
    for (const k of Object.keys(updated) as (keyof Patch)[]) {
      if (JSON.stringify(updated[k]) === JSON.stringify(saved[k])) delete updated[k];
    }
    replace(updated);
  }

  function toggle(key: KeysOf<boolean>, title: string, hint?: string, disabled = false) {
    return (
      <label className="flex cursor-pointer items-start gap-2.5 text-sm has-disabled:opacity-50">
        <input
          {...attrs(key)}
          type="checkbox"
          className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
          disabled={disabled}
          checked={Boolean(c[key])}
          onChange={(e) => change({ [key]: e.target.checked })}
        />
        <span>
          <span className="font-medium">{title}</span>
          {hint && <span className={`mt-1 block ${secondary}`}>{hint}</span>}
        </span>
      </label>
    );
  }

  function numeric(key: keyof typeof numbers, disabled = false) {
    const [title, min, max] = numbers[key];
    return (
      <Field title={title}>
        <input
          {...attrs(key)}
          type="number"
          className={field}
          required
          min={min}
          max={max}
          disabled={disabled}
          value={Number.isNaN(c[key]) ? "" : c[key]}
          onChange={(e) => change({ [key]: e.target.valueAsNumber })}
        />
      </Field>
    );
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!dirty || busy || saving) return;
    setError("");
    if (issues.length) {
      setShowValidation(true);
      locateIssue();
      return;
    }
    const submitted = new Map(unsaved);
    setSaving(true);
    try {
      const updated = await api.updateConfig({ feishuCopilot: payload });
      const acknowledged = updated?.feishuCopilot;
      if (
        !acknowledged ||
        (Object.keys(payload) as (keyof Patch)[]).some(
          (key) => JSON.stringify(payload[key]) !== JSON.stringify(acknowledged[key]),
        )
      ) {
        throw new Error("服务端未确认全部修改，请刷新后核对。");
      }
      onConfigSaved?.(updated);
      for (const [sectionId, changes] of submitted) {
        if (unsaved.get(sectionId) === changes) unsaved.delete(sectionId);
      }
      onUnsavedChange();
      setShowValidation(false);
      try {
        await reload();
        onToast("副驾设置已全部保存", "ok");
      } catch {
        onToast("设置已保存，刷新失败，请稍后重试。", "err");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      onToast("副驾修改已保留。" + message, "err");
    } finally {
      setSaving(false);
    }
  }

  if (section === "inbox" && !dirty) return null;

  return (
    <form noValidate onSubmit={save} className="min-w-0 space-y-4 [&_[aria-invalid=true]]:border-rose-500">
      {section !== "inbox" && (
        <fieldset key={section} disabled={busy === "save-cfg"} className="min-w-0 space-y-4">
          {section === "strategy" && (
            <>
              <section className={panel}>
                <h2 className="mb-4 flex items-center gap-2 font-semibold">
                  <SlidersHorizontal className="h-4 w-4 text-blue-600" />
                  巡检频率
                </h2>
                <div className="mb-5 grid gap-2 sm:grid-cols-3">
                  {(
                    [
                      ["节能", 60],
                      ["均衡", 20],
                      ["实时", 5],
                    ] as const
                  ).map(([label, seconds]) => {
                    const active = c.pollIntervalSeconds === seconds;
                    return (
                      <button
                        type="button"
                        key={label}
                        aria-pressed={active}
                        onClick={() => change({ pollIntervalSeconds: seconds })}
                        className={`flex items-center gap-2 rounded-xl border px-4 py-3 text-left text-sm ${
                          active
                            ? "border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-500/10 dark:text-blue-300"
                            : "border-zinc-200 hover:border-blue-400 dark:border-zinc-700"
                        }`}
                      >
                        <span className="font-semibold">{label}</span>
                        <span>每 {seconds} 秒</span>
                        {active && <Check className="ml-auto h-4 w-4" />}
                      </button>
                    );
                  })}
                </div>
                <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                  {numeric("pollIntervalSeconds")}
                  {numeric("lookbackMinutes")}
                  {numeric("maxChatsPerScan")}
                  {numeric("maxNewDraftsPerScan")}
                </div>
              </section>

              <section className={panel}>
                <h2 className="mb-4 font-semibold">消息范围</h2>
                <div className={checkGrid}>
                  {toggle("includeP2P", "扫描单聊")}
                  {toggle("includeGroups", "扫描群聊")}
                  {toggle("excludeMuted", "跳过免打扰群的普通消息")}
                  {toggle("scanMutedForMentions", "免打扰群仍查找 @我")}
                  {toggle("includeThreadReplies", "检查话题内的回复与提及")}
                  {toggle("includeBotMentions", "接收机器人直接 @我 的消息")}
                  {toggle("includeMentionAll", "将 @所有人 也视为 @我")}
                </div>
              </section>

              <section className={panel}>
                <h2 className="mb-4 flex items-center gap-2 font-semibold">
                  <Clock3 className="h-4 w-4 text-blue-600" />
                  提醒和免打扰
                </h2>
                <div className="space-y-4">
                  <div>
                    <Field title="即时提醒范围">
                      <select
                        {...attrs("notificationMode")}
                        aria-describedby="copilot-notificationMode-hint"
                        className={field}
                        value={c.notificationMode}
                        onChange={(e) =>
                          change({ notificationMode: e.target.value as FeishuCopilotConfig["notificationMode"] })
                        }
                      >
                        <option value="standard">标准</option>
                        <option value="focused">减少群聊提醒</option>
                        <option value="priority">仅高优和 @我</option>
                      </select>
                    </Field>
                    <p id="copilot-notificationMode-hint" className={`mt-1.5 ${secondary}`} aria-live="polite">
                      {priorityOnly
                        ? "除高优消息和 @我 外，单聊和群聊都按下方时间汇总。"
                        : c.notificationMode === "focused"
                          ? "群聊里只即时提醒高优消息和直接找你的消息，其他群消息定时汇总。单聊照常提醒。"
                          : "副驾判断需要回复时就推送草稿。可在下方单独合并低优消息。"}
                    </p>
                  </div>
                  {priorityOnly ? (
                    <p {...attrs("lowUrgencyDigestEnabled")} className={`flex items-start gap-2 ${secondary}`}>
                      <Check aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
                      低优消息已自动合并汇总。切换到其他范围后，可单独设置。
                    </p>
                  ) : (
                    toggle(
                      "lowUrgencyDigestEnabled",
                      "低优消息合并汇总",
                      "将提醒范围内的低优消息也留到汇总时再提醒。",
                    )
                  )}
                  <details open={usesDigest || invalid("digestTimes") || invalid("digestIntervalMinutes")}>
                    <summary className="cursor-pointer text-sm font-medium">汇总时间</summary>
                    <div className={`mt-3 ${group}`}>
                      <Field title="推送方式">
                        <select
                          className={field}
                          {...attrs("digestSchedule")}
                          value={fixed ? "fixed" : "interval"}
                          onChange={(e) =>
                            change({ digestSchedule: e.target.value === "fixed" ? "fixed" : "interval" })
                          }
                        >
                          <option value="interval">按时间间隔</option>
                          <option value="fixed">每天固定时间</option>
                        </select>
                      </Field>
                      {(fixed || invalid("digestTimes")) && (
                        <div>
                          <p className="mb-1.5 text-sm font-medium">每日汇总时间（本地时区）</p>
                          <div className="flex flex-wrap items-center gap-2">
                            {times.map((time, i) => (
                              <div className="flex items-center gap-1" key={i}>
                                <input
                                  className={field}
                                  aria-label={`汇总时间 ${i + 1}`}
                                  type="time"
                                  required
                                  {...attrs("digestTimes", i)}
                                  value={time}
                                  onChange={(e) =>
                                    change({
                                      digestTimes: times.map((t, j) => (j === i ? e.target.value : t)),
                                    })
                                  }
                                />
                                {times.length > 1 && (
                                  <button
                                    type="button"
                                    aria-label={`删除汇总时间 ${i + 1}`}
                                    className="p-1"
                                    onClick={() => change({ digestTimes: times.filter((_, j) => j !== i) })}
                                  >
                                    <X className="h-4 w-4" />
                                  </button>
                                )}
                              </div>
                            ))}
                            {times.length < 8 && (
                              <button
                                type="button"
                                className="inline-flex items-center gap-1 text-sm text-blue-600 dark:text-blue-400"
                                onClick={() => change({ digestTimes: [...times, ""] })}
                              >
                                <Plus className="h-4 w-4" />
                                添加时间
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                      {(!fixed || invalid("digestIntervalMinutes")) && numeric("digestIntervalMinutes")}
                    </div>
                  </details>
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-100 pt-4 dark:border-zinc-800">
                    {toggle(
                      "quietHoursEnabled",
                      "工作时段外自动静音",
                      "静音期间的普通消息暂存到汇总队列。",
                    )}
                    <button
                      type="button"
                      className="text-sm text-blue-600 dark:text-blue-400"
                      onClick={() =>
                        change({
                          quietHoursEnabled: true,
                          quietWeekends: true,
                          quietWorkStart: "09:00",
                          quietWorkEnd: "18:00",
                          quietAllowUrgentMentions: true,
                        })
                      }
                    >
                      套用工作日 09:00–18:00
                    </button>
                  </div>
                  {(c.quietHoursEnabled || invalid("quietWorkStart") || invalid("quietWorkEnd")) && (
                    <div className={group}>
                      <Field title="工作开始">
                        <input
                          type="time"
                          required
                          className={field}
                          {...attrs("quietWorkStart")}
                          value={c.quietWorkStart}
                          onChange={(e) => change({ quietWorkStart: e.target.value })}
                        />
                      </Field>
                      <Field title="工作结束">
                        <input
                          type="time"
                          required
                          className={field}
                          {...attrs("quietWorkEnd")}
                          value={c.quietWorkEnd}
                          onChange={(e) => change({ quietWorkEnd: e.target.value })}
                        />
                      </Field>
                      {toggle("quietWeekends", "周末全天静音")}
                    </div>
                  )}
                  {toggle("quietAllowUrgentMentions", "静音时仍提醒 @我 和高优消息")}
                </div>
              </section>
              <section className={panel}>
                <h2 className="mb-4 font-semibold">草稿处理与保留</h2>
                {toggle(
                  "autoResolveReplies",
                  "自动标记我已回复的消息",
                  "巡检时识别引用原消息的回复，以及单聊中 1 小时内紧接对方消息的文字回复。明确关联的 AI 任务同步结果后也会移入「已处理」。可随时恢复保留期内的草稿。",
                )}
                <h3 className="mb-1 mt-4 text-sm font-medium">草稿保留时间</h3>
                <p className={`mb-4 ${secondary}`}>
                  按最近更新的时间计算。已处理保留时间设为 0 时，所有草稿均不自动清理。
                </p>
                <div className={group}>
                  {numeric("draftRetentionHours")}
                  {numeric(
                    "pendingDraftRetentionHours",
                    c.draftRetentionHours === 0 && !invalid("pendingDraftRetentionHours"),
                  )}
                </div>
              </section>
            </>
          )}
          {section === "capabilities" && (
            <>
              <section className={panel}>
                <h2 className="mb-4 flex items-center gap-2 font-semibold">
                  <Sparkles className="h-4 w-4 text-blue-600" />
                  用于起草的上下文
                </h2>
                <div className={checkGrid}>
                  {toggle("enableImageRecognition", "识别聊天图片", "下载聊天图片，用 AI 理解图片和截图。")}
                  {toggle(
                    "enableFileReading",
                    "读取文本附件",
                    "读取不超过 128 KB 的文本、日志和脚本，不执行文件。",
                  )}
                  {toggle(
                    "enableHistorySearch",
                    "查找历史消息",
                    "需要此前结论或链接时，查找相关飞书消息。",
                  )}
                  {toggle("calendarAwareDrafts", "参考飞书日程", "收到约会邀请时，结合日历空档起草回复。")}
                  {toggle(
                    "enableLinkResolution",
                    "解析消息中的链接",
                    "只读获取公开网页、X 帖子和工作文档，供副驾起草回复。",
                  )}
                  {toggle(
                    "autoResolveInternalLinks",
                    "起草前自动读取链接",
                    "单聊、群里 @我 和表情捞回时，每次最多读取 2 个链接。访问公开网页时不携带登录凭据。",
                    !c.enableLinkResolution,
                  )}
                </div>
                {((c.enableLinkResolution && c.autoResolveInternalLinks) ||
                  invalid("linkResolverDomains")) && (
                  <div className="mt-4">
                    <Field title="交给本地 Agent 解析的其他可信域名（可选）">
                      <input
                        className={field}
                        {...attrs("linkResolverDomains")}
                        value={c.linkResolverDomains.join(",")}
                        placeholder="例如 notion.so, docs.example.com"
                        onChange={(e) => change({ linkResolverDomains: e.target.value.split(",") })}
                      />
                    </Field>
                  </div>
                )}
                <div className="mt-4">
                  {toggle(
                    "enableQuickNetworkProbe",
                    "在草稿和卡片中提供只读网络自检",
                    "点击后检查网络连通性，将结果填入草稿。",
                  )}
                </div>
              </section>

              <section className={panel}>
                <h2 className="mb-4 flex items-center gap-2 font-semibold">
                  <MessageSquareText className="h-4 w-4 text-blue-600" />
                  回复偏好
                </h2>
                <div className={group}>
                  {toggle("enableEmojiReactions", "推荐表情回复")}
                  {toggle(
                    "reactionRecallEnabled",
                    "用表情唤回已读消息",
                    "给消息添加指定表情，重新起草回复并推送卡片。",
                  )}
                  {c.reactionRecallEnabled && (
                    <div className="sm:col-start-2">
                      <Field title="唤回表情">
                        <select
                          className={field}
                          {...attrs("reactionRecallEmoji")}
                          value={c.reactionRecallEmoji}
                          onChange={(e) => change({ reactionRecallEmoji: e.target.value })}
                        >
                          <option value="Typing">⌨️ 敲键盘</option>
                          <option value="OnIt">👀 在看</option>
                          <option value="Pin">📌 标记</option>
                          <option value="Get">☑️ 收到</option>
                          <option value="OneSecond">⏳ 稍等</option>
                        </select>
                      </Field>
                    </div>
                  )}
                  {toggle(
                    "appendAiGeneratedTag",
                    "在回复末尾附加 AI 标识",
                    "用于副驾回复及代码助手的同步回复。",
                  )}
                  {c.appendAiGeneratedTag && (
                    <Field title="标识文案">
                      <input
                        className={field}
                        placeholder={DEFAULT_AI_GENERATED_TAG}
                        {...attrs("aiGeneratedTagText")}
                        value={c.aiGeneratedTagText}
                        onChange={(e) => change({ aiGeneratedTagText: e.target.value })}
                      />
                    </Field>
                  )}
                </div>
                <details className="mt-5 border-t border-zinc-100 pt-4 dark:border-zinc-800">
                  <summary className="cursor-pointer text-sm font-medium">
                    高级设置 · 副驾系统提示词
                  </summary>
                  <textarea
                    className={`mt-3 leading-relaxed ${field}`}
                    rows={9}
                    aria-label="副驾系统提示词"
                    {...attrs("systemPrompt")}
                    value={c.systemPrompt}
                    onChange={(e) => change({ systemPrompt: e.target.value })}
                  />
                </details>
              </section>
            </>
          )}

          {section === "channels" && (
            <section className={panel}>
              <h2 className="mb-4 font-semibold">回复发送方式</h2>
              <div className={group}>
                <Field title="本人回复通道">
                  <select
                    className={field}
                    {...attrs("replyDeliveryMode")}
                    value={c.replyDeliveryMode}
                    onChange={(e) =>
                      change({
                        replyDeliveryMode: e.target.value as FeishuCopilotConfig["replyDeliveryMode"],
                      })
                    }
                  >
                    <option value="web_browser">飞书网页版</option>
                    <option value="auto">自动选择（优先开放接口）</option>
                    <option value="openapi">开放接口（需本人发送权限）</option>
                  </select>
                </Field>
                {toggle(
                  "wsCallbacksEnabled",
                  "启用卡片回调",
                  "保持长连接，接收飞书卡片上的确认和忽略操作。",
                )}
              </div>
              <details
                className="mt-5 border-t border-zinc-100 pt-4 dark:border-zinc-800"
                open={c.replyDeliveryMode !== "openapi"}
              >
                <summary className="cursor-pointer text-sm font-medium">
                  网页版配置 · 浏览器与 Chrome CDP
                </summary>
                <div className={`mt-4 ${group}`}>
                  {toggle(
                    "webAutoFillOnly",
                    "网页版仅填入草稿",
                    "打开会话并填入回复，等待你在网页版手动发送。仅对网页版生效。",
                  )}
                  {toggle(
                    "webHeadlessSend",
                    "后台静默发送",
                    "仅对自动发送生效。仅填入草稿时仍会打开窗口。",
                  )}
                  <Field title="使用浏览器">
                    <select
                      className={field}
                      {...attrs("webBrowserChannel")}
                      value={c.webBrowserChannel}
                      onChange={(e) =>
                        change({
                          webBrowserChannel: e.target.value as FeishuCopilotConfig["webBrowserChannel"],
                        })
                      }
                    >
                      <option value="auto">自动选择（优先 Chrome）</option>
                      <option value="chrome">Google Chrome</option>
                      <option value="msedge">Microsoft Edge</option>
                    </select>
                  </Field>
                  <Field title="飞书网页版入口">
                    <input
                      className={field}
                      type="url"
                      {...attrs("webMessengerUrl")}
                      value={c.webMessengerUrl}
                      onChange={(e) => change({ webMessengerUrl: e.target.value })}
                    />
                  </Field>
                  <Field title="Chrome CDP 地址（可选）">
                    <input
                      className={field}
                      placeholder="留空使用独立浏览器配置"
                      {...attrs("webCdpUrl")}
                      value={c.webCdpUrl}
                      onChange={(e) => change({ webCdpUrl: e.target.value })}
                    />
                  </Field>
                </div>
              </details>
            </section>
          )}
        </fieldset>
      )}
      <div className="sticky bottom-3 z-10 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl border border-zinc-200 bg-white px-4 py-3 text-sm shadow-sm dark:border-zinc-700 dark:bg-zinc-900">
        <div className="min-w-0 flex-auto">
          {error ? (
            <p role="alert" className="text-rose-600 dark:text-rose-400">
              保存失败，修改仍已保留。{error}
            </p>
          ) : firstIssue ? (
            <p role="alert" id="copilot-issue" className="text-rose-600 dark:text-rose-400">
              {preferenceSections[firstIssue.section]} · {firstIssue.message}{" "}
              <button type="button" className="font-medium underline" onClick={locateIssue}>
                定位{issues.length > 1 ? "（共 " + issues.length + " 项）" : ""}
              </button>
            </p>
          ) : (
            <span
              role="status"
              className={dirty ? "font-medium text-amber-700 dark:text-amber-300" : secondary}
            >
              {dirty ? changedSections + "有未保存的修改" : "副驾设置已同步"}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {section !== "inbox" && unsaved.has(section) && unsaved.size > 1 && (
            <button type="button" disabled={busy !== null} onClick={() => setConfirmUndo(section)}>
              撤销本区
            </button>
          )}
          {dirty && (
            <button type="button" disabled={busy !== null} onClick={() => setConfirmUndo("all")}>
              撤销全部
            </button>
          )}
          <button
            type="submit"
            disabled={!dirty || busy !== null}
            className="rounded-lg bg-blue-600 px-4 py-2 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {busy === "save-cfg" ? "保存中…" : "保存全部设置"}
          </button>
        </div>
      </div>
      <ConfirmDialog
        open={confirmUndo !== null}
        title={confirmUndo === "all" ? "撤销所有未保存的副驾设置？" : "撤销本区修改？"}
        description={
          confirmUndo && confirmUndo !== "all"
            ? `「${preferenceSections[confirmUndo]}」将恢复为已保存的设置，其他分区的修改和草稿编辑不受影响。`
            : changedSections + "将恢复为已保存的设置，草稿编辑不受影响。"
        }
        confirmLabel="确认撤销"
        onCancel={() => setConfirmUndo(null)}
        onConfirm={reset}
      />
    </form>
  );
}
