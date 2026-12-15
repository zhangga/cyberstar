import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import bplistCreator from "bplist-creator";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigManager } from "../src/server/config.js";
import { AITriageClient } from "../src/server/core/ai.js";
import { EventBus } from "../src/server/core/bus.js";
import { FeishuClient } from "../src/server/core/feishu.js";
import {
  MacWeChatWatcherPlugin,
  parseNotificationBlob,
  readNewNotifications,
} from "../src/server/plugins/macWechat.js";
import { Storage } from "../src/server/storage.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberstar-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createSyntheticMacDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE app (app_id INTEGER PRIMARY KEY, identifier TEXT NOT NULL);
    CREATE TABLE record (
      rec_id INTEGER PRIMARY KEY AUTOINCREMENT,
      app_id INTEGER NOT NULL,
      data BLOB,
      delivered_date REAL
    );
    INSERT INTO app (app_id, identifier) VALUES (1, 'com.tencent.xinWeChat');
    INSERT INTO app (app_id, identifier) VALUES (2, 'com.apple.mail');
  `);
  return db;
}

function insertNotif(
  db: DatabaseSync,
  appId: number,
  opts: { title: string; body: string; subtitle?: string; iden?: string; deliveredDate?: number },
): number {
  const blob = bplistCreator({
    app: appId === 1 ? "com.tencent.xinWeChat" : "com.apple.mail",
    req: {
      titl: opts.title,
      subt: opts.subtitle ?? "",
      body: opts.body,
      iden: opts.iden ?? "notif-1",
    },
  });
  const res = db
    .prepare("INSERT INTO record (app_id, data, delivered_date) VALUES (?, ?, ?)")
    .run(appId, blob, opts.deliveredDate ?? 787449600);
  return Number(res.lastInsertRowid);
}

describe("macOS Notification Center SQLite + bplist watcher", () => {
  it("parses binary plist notification payload accurately", () => {
    const blob = bplistCreator({
      req: { titl: "项目群", subt: "张三", body: "接口已上线", iden: "abc" },
    });
    const evt = parseNotificationBlob(blob, {
      recId: 42,
      bundleId: "com.tencent.xinWeChat",
      deliveredDate: 787449600, // 2025-12-15T00:00:00.000Z
    });
    expect(evt).not.toBeNull();
    expect(evt!.sender).toBe("项目群");
    expect(evt!.subtitle).toBe("张三");
    expect(evt!.body).toBe("接口已上线");
    expect(evt!.externalId).toBe("mac_nc:42:abc");
    expect(evt!.receivedAt).toBe("2025-12-15T00:00:00.000Z");
  });

  it("reads only matching bundle IDs incrementally", () => {
    const dir = makeTmpDir();
    const ncPath = path.join(dir, "nc.db");
    const db = createSyntheticMacDb(ncPath);
    try {
      const r1 = insertNotif(db, 1, { title: "老消息", body: "历史消息", iden: "old-1" });
      insertNotif(db, 2, { title: "Mail", body: "非微信", iden: "mail-1" });
      const r3 = insertNotif(db, 1, { title: "李四", body: "新消息请查收", iden: "wx-2" });

      const { maxRecId, events } = readNewNotifications(ncPath, {
        afterRecId: r1,
        bundleIds: ["com.tencent.xinWeChat"],
      });
      expect(maxRecId).toBe(r3);
      expect(events).toHaveLength(1);
      expect(events[0].sender).toBe("李四");
      expect(events[0].body).toBe("新消息请查收");
    } finally {
      db.close();
    }
  });

  it("initializes watermark on first boot and forwards only newly arrived WeChat alerts", async () => {
    const dir = makeTmpDir();
    const ncPath = path.join(dir, "nc.db");
    const db = createSyntheticMacDb(ncPath);
    insertNotif(db, 1, { title: "历史联系人", body: "旧通知", iden: "hist-1" });

    const storage = new Storage(path.join(dir, "cyberstar.db"));
    const cfgMgr = new ConfigManager(storage);
    const feishu = new FeishuClient(() => cfgMgr.config.feishu);
    const ai = new AITriageClient(() => cfgMgr.config.ai);

    const sent: Array<{ sender: string; urgency?: string }> = [];
    feishu.sendNotification = async (event, opts) => {
      sent.push({ sender: event.sender, urgency: opts?.urgency });
      return "om_mock_ts_1";
    };

    const bus = new EventBus(cfgMgr, storage, feishu, ai);
    const plugin = new MacWeChatWatcherPlugin(cfgMgr, storage, bus);

    try {
      // 1st poll sets watermark without spamming history
      expect(await plugin.pollOnce(ncPath)).toBe(0);
      expect(sent).toHaveLength(0);

      // Insert non-WeChat + urgent WeChat
      insertNotif(db, 2, { title: "Mail", body: "广告", iden: "m-2" });
      insertNotif(db, 1, { title: "王五", body: "紧急：合同需要确认", iden: "wx-3" });

      expect(await plugin.pollOnce(ncPath)).toBe(1);
      expect(sent).toEqual([{ sender: "王五", urgency: "high" }]);

      // Subsequent poll with no new rows sends nothing
      expect(await plugin.pollOnce(ncPath)).toBe(0);
      expect(sent).toHaveLength(1);
    } finally {
      db.close();
      storage.close();
    }
  });
});
