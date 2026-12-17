import { useEffect, useState } from "react";
import { ChevronRight, Copy, ExternalLink, RefreshCw } from "lucide-react";
import type { CopilotDraftRecord, FeishuDomain } from "../../shared/schemas.js";
import { api } from "../lib/api";

/** Only request private message text when the user opens the corresponding row. */
export function ReplyPreview({ id, domain, onOpen, onToast }: {
  id: number;
  domain: FeishuDomain;
  onOpen: () => void;
  onToast: (msg: string, tone?: "ok" | "err") => void;
}) {
  const [draft, setDraft] = useState<CopilotDraftRecord | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    setError("");
    setDraft(null);
    api.listCopilotDrafts({ focusId: id, limit: 1, status: "outstanding" }).then(({ items }) => {
      if (!current) return;
      // focusId ranks a match first. A deleted draft can return another conversation.
      if (items[0]?.id === id) setDraft(items[0]);
      else setError("这条草稿已不在待处理列表中，请刷新工作台。");
    }).catch(() => {
      if (current) setError("暂时无法读取草稿。");
    });
    return () => { current = false; };
  }, [id, retry]);

  const reply = draft?.editedReply.trim() || draft?.suggestedReply.trim();
  const applinkHost = domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
  async function copyReply() {
    if (!reply) return;
    try {
      await navigator.clipboard.writeText(reply);
      onToast("已复制回复草稿", "ok");
    } catch {
      onToast("无法访问剪贴板，请选中草稿文字手动复制。", "err");
    }
  }
  return (
    <section className="reply-preview" aria-label="飞书回复预览" id={"preview-" + id}>
      {error ? <div className="flex flex-wrap items-center gap-2">
        <p role="alert">{error}</p>
        <button className="queue-action" onClick={() => setRetry(n => n + 1)}><RefreshCw />重试</button>
      </div> : !draft ? <p role="status">正在读取草稿…</p> : <>
        <h3 className="flex items-center justify-between gap-2">
          原消息
          {draft.chatId.startsWith("oc_") && <a className="queue-action" target="_blank" rel="noopener noreferrer"
            href={`https://${applinkHost}/client/chat/open?openChatId=${encodeURIComponent(draft.chatId)}`}>
            打开原会话 <ExternalLink />
          </a>}
        </h3>
        <p>{draft.originalText || "暂无文字内容"}</p>
        <h3>回复草稿</h3>
        <p>{reply || "还没有回复草稿，请到详情中处理。"}</p>
        {draft.replyMessageId.startsWith("web_fill_") && <p className="text-amber-700 dark:text-amber-300">
          已填入网页版，请到原会话核对发送状态。
        </p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {reply && <button className="queue-action" onClick={copyReply}><Copy />复制草稿</button>}
          <button className="queue-action" onClick={onOpen}>查看详情<ChevronRight /></button>
        </div>
      </>}
    </section>
  );
}
