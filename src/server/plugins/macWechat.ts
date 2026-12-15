import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import bplistParser from "bplist-parser";
import type { MacDiagnostics, NotificationEvent } from "../../shared/schemas.js";
import { BasePlugin, currentPlatformName } from "../core/plugin.js";

const COCOA_EPOCH_OFFSET_MS = 978307200 * 1000;
const WATERMARK_KEY = "mac_wechat.last_rec_id";

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function locateMacosNotificationDb(override = ""): string | null {
  if (override.trim()) {
    return path.resolve(override.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
  }

  // macOS 15 Sequoia and newer
  const sequoiaPath = path.join(
    os.homedir(),
    "Library",
    "Group Containers",
    "group.com.apple.usernoted",
    "db2",
    "db",
  );
  if (fs.existsSync(sequoiaPath)) {
    return sequoiaPath;
  }

  // macOS 14 Sonoma and earlier
  if (currentPlatformName() === "darwin") {
    try {
      const darwinUserDir = execFileSync("getconf", ["DARWIN_USER_DIR"], {
        encoding: "utf-8",
        timeout: 3000,
      }).trim();
      if (darwinUserDir) {
        const legacy = path.join(darwinUserDir, "com.apple.notificationcenter", "db2", "db");
        if (fs.existsSync(legacy)) {
          return legacy;
        }
      }
    } catch {
      // Ignore fallback error
    }
  }

  return null;
}

export function parseCocoaTimestamp(deliveredDate: unknown): string {
  if (typeof deliveredDate === "number" && Number.isFinite(deliveredDate)) {
    return new Date(COCOA_EPOCH_OFFSET_MS + deliveredDate * 1000).toISOString();
  }
  if (deliveredDate instanceof Date && !Number.isNaN(deliveredDate.getTime())) {
    return deliveredDate.toISOString();
  }
  return new Date().toISOString();
}

export function parseNotificationBlob(
  dataBlob: Uint8Array | Buffer | null | undefined,
  meta: { recId: number; bundleId: string; deliveredDate: unknown },
): NotificationEvent | null {
  if (!dataBlob || dataBlob.length === 0) return null;

  let parsedList: unknown[];
  try {
    parsedList = bplistParser.parseBuffer(Buffer.from(dataBlob));
  } catch {
    return null;
  }

  const root = parsedList?.[0];
  if (!root || typeof root !== "object") return null;

  const plist = root as Record<string, unknown>;
  const req =
    plist.req && typeof plist.req === "object"
      ? (plist.req as Record<string, unknown>)
      : {};

  const title = String(req.titl ?? "").trim();
  const subtitle = String(req.subt ?? "").trim();
  const body = String(req.body ?? "").trim();
  const iden = String(req.iden ?? "").trim();
  const appBundle = meta.bundleId || String(plist.app ?? "com.tencent.xinWeChat");

  if (!body && !title) return null;

  const sender = title || subtitle || "微信";
  const content = body || subtitle || title;
  const effectiveDate = meta.deliveredDate ?? plist.date;
  const receivedAt = parseCocoaTimestamp(effectiveDate);
  const externalId = iden ? `mac_nc:${meta.recId}:${iden}` : `mac_nc:${meta.recId}`;

  return {
    source: "mac_wechat",
    appBundle,
    sender,
    subtitle: subtitle !== sender ? subtitle : "",
    body: content,
    receivedAt,
    externalId,
    rawMeta: { recId: meta.recId, iden },
  };
}

function queryReadonlySqlite<T extends Record<string, unknown>>(
  dbPath: string,
  sql: string,
  params: (string | number)[] = [],
): T[] {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare(sql).all(...params) as T[];
    } finally {
      db.close();
    }
  } catch {
    // WAL-safe snapshot fallback: copy db + db-wal + db-shm into a private temp directory
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-nc-"));
    try {
      const dstDb = path.join(tmpDir, "db");
      fs.copyFileSync(dbPath, dstDb);
      for (const suffix of ["-wal", "-shm"]) {
        const sibling = `${dbPath}${suffix}`;
        if (fs.existsSync(sibling)) {
          fs.copyFileSync(sibling, `${dstDb}${suffix}`);
        }
      }
      const db = new DatabaseSync(dstDb, { readOnly: true });
      try {
        return db.prepare(sql).all(...params) as T[];
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

export function readMaxRecId(dbPath: string): number {
  const rows = queryReadonlySqlite<{ max_id: number }>(
    dbPath,
    "SELECT COALESCE(MAX(rec_id), 0) AS max_id FROM record",
  );
  return Number(rows[0]?.max_id ?? 0);
}

export function readNewNotifications(
  dbPath: string,
  opts: { afterRecId: number; bundleIds: string[] },
): { maxRecId: number; events: NotificationEvent[] } {
  const rows = queryReadonlySqlite<{
    rec_id: number;
    identifier: string | null;
    data: Uint8Array | null;
    delivered_date: number | null;
  }>(
    dbPath,
    `
    SELECT r.rec_id, COALESCE(a.identifier, '') AS identifier, r.data, r.delivered_date
    FROM record r
    LEFT JOIN app a ON r.app_id = a.app_id
    WHERE r.rec_id > ?
    ORDER BY r.rec_id ASC
    `,
    [opts.afterRecId],
  );

  const targetSet = new Set(
    opts.bundleIds.map((b) => b.trim().toLowerCase()).filter(Boolean),
  );
  let maxSeen = opts.afterRecId;
  const events: NotificationEvent[] = [];

  for (const row of rows) {
    const recId = Number(row.rec_id);
    if (recId > maxSeen) maxSeen = recId;
    const bundleId = String(row.identifier ?? "").trim();
    if (targetSet.size > 0 && !targetSet.has(bundleId.toLowerCase())) {
      continue;
    }
    const evt = parseNotificationBlob(row.data, {
      recId,
      bundleId,
      deliveredDate: row.delivered_date,
    });
    if (evt) events.push(evt);
  }

  return { maxRecId: maxSeen, events };
}

export function diagnoseMacosDb(
  dbPathOverride = "",
  bundleIds: string[] = ["com.tencent.xinWeChat"],
): MacDiagnostics {
  const platform = currentPlatformName();
  const dbPath = locateMacosNotificationDb(dbPathOverride);

  if (platform !== "darwin" && !dbPathOverride.trim()) {
    return {
      platform,
      supported: false,
      readable: false,
      dbPath: "",
      hint: "当前为非 macOS 系统。Mac 微信监听插件将在 macOS 上自动激活；当前可用管理后台的「微信通知全链路模拟器」联调飞书与规则。",
    };
  }

  if (!dbPath || !fs.existsSync(dbPath)) {
    return {
      platform,
      supported: true,
      readable: false,
      dbPath: dbPath ?? "",
      hint: "未找到 macOS 通知中心数据库，请确认系统版本或在插件参数中指定 dbPathOverride。",
    };
  }

  try {
    const maxRecId = readMaxRecId(dbPath);
    const apps = queryReadonlySqlite<{ identifier: string }>(
      dbPath,
      "SELECT identifier FROM app",
    );
    const found = new Set(apps.map((r) => String(r.identifier ?? "")));
    const wechatRegistered = bundleIds.some((id) => found.has(id));
    return {
      platform,
      supported: true,
      readable: true,
      dbPath,
      maxRecId,
      wechatRegistered,
      hint: wechatRegistered
        ? "已具备通知数据库读取权限，且检测到微信通知记录。"
        : "已具备通知数据库读取权限，暂未看到微信记录（请确认 Mac 微信开启系统通知且当前不在前台焦点窗口）。",
    };
  } catch (err) {
    return {
      platform,
      supported: true,
      readable: false,
      dbPath,
      error: err instanceof Error ? err.message : String(err),
      hint:
        "读取通知数据库被拒绝！请打开 Mac「系统设置 → 隐私与安全性 → 完全磁盘访问权限」，" +
        "将运行 CyberStar 的终端（Terminal / iTerm2）加入白名单并重启终端。",
    };
  }
}

export class MacWeChatWatcherPlugin extends BasePlugin {
  readonly id = "mac_wechat";
  readonly name = "Mac 微信通知监听";
  readonly description =
    "只读监听 macOS 通知中心 SQLite + bplist 中的微信弹窗（不注入微信、零封号风险），过滤后推送至飞书。";
  override readonly platforms = ["darwin"];
  override readonly maturity = "active" as const;

  isEnabled(): boolean {
    return this.configManager.config.macWechat.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.configManager.updateFromPatch({ macWechat: { enabled } });
  }

  async pollOnce(dbPath: string): Promise<number> {
    const cfg = this.configManager.config.macWechat;
    const savedWatermark = this.storage.getKv<number>(WATERMARK_KEY);

    if (savedWatermark === null || typeof savedWatermark !== "number") {
      const currentMax = readMaxRecId(dbPath);
      this.storage.setKv(WATERMARK_KEY, currentMax);
      this.stats.lastRecId = currentMax;
      this.statusMessage = `已初始化水位线（rec_id=${currentMax}），等待新微信通知`;
      this.touchHeartbeat();
      return 0;
    }

    const { maxRecId, events } = readNewNotifications(dbPath, {
      afterRecId: savedWatermark,
      bundleIds: cfg.bundleIds,
    });

    // Handle DB reset / recreation where rec_id restarts below stored watermark
    if (maxRecId < savedWatermark) {
      const currentMax = readMaxRecId(dbPath);
      this.storage.setKv(WATERMARK_KEY, currentMax);
      this.stats.lastRecId = currentMax;
      return 0;
    }

    let processed = 0;
    for (const evt of events) {
      await this.bus.process(evt);
      processed += 1;
    }

    if (maxRecId > savedWatermark) {
      this.storage.setKv(WATERMARK_KEY, maxRecId);
    }

    const prevSeen = Number(this.stats.seenCount ?? 0);
    this.stats.lastRecId = maxRecId;
    this.stats.seenCount = prevSeen + processed;
    this.stats.dbPath = dbPath;
    this.lastError = null;
    this.state = "running";
    this.statusMessage = `监听中（rec_id=${maxRecId}，累计捕获 ${this.stats.seenCount} 条）`;
    this.touchHeartbeat();
    return processed;
  }

  protected override async runLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const cfg = this.configManager.config.macWechat;
      const intervalMs = Math.max(500, cfg.pollIntervalSeconds * 1000);
      const dbPath = locateMacosNotificationDb(cfg.dbPathOverride);

      if (!dbPath || !fs.existsSync(dbPath)) {
        this.state = "error";
        this.lastError = "未定位到 macOS 通知中心数据库";
        this.statusMessage = "未找到通知中心数据库，请检查系统权限或路径覆盖";
      } else {
        try {
          await this.pollOnce(dbPath);
        } catch (err) {
          this.state = "error";
          this.lastError = err instanceof Error ? err.message : String(err);
          this.statusMessage = `读取通知库失败：${this.lastError}`;
        }
      }

      await sleepAbortable(intervalMs, signal);
    }
  }
}
