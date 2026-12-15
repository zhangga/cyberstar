import { exec } from "node:child_process";
import { serve } from "@hono/node-server";
import { diagnoseMacosDb } from "./plugins/macWechat.js";
import { CYBERSTAR_VERSION, CyberStarRuntime } from "./runtime.js";
import { createApp } from "./web/app.js";

function parseArgs(argv: string[]): {
  command: string;
  host?: string;
  port?: number;
  dataDir?: string;
  openBrowser: boolean;
} {
  const args = argv.slice(2);
  let command = "serve";
  if (args[0] && !args[0].startsWith("-")) {
    command = args.shift()!;
  }

  let host: string | undefined;
  let port: number | undefined;
  let dataDir: string | undefined;
  let openBrowser = false;

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === "--host" && args[i + 1]) host = args[++i];
    else if (flag === "--port" && args[i + 1]) port = Number.parseInt(args[++i], 10);
    else if (flag === "--data-dir" && args[i + 1]) dataDir = args[++i];
    else if (flag === "--open") openBrowser = true;
  }

  return { command, host, port, dataDir, openBrowser };
}

function openUrlInBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? `open "${url}"`
      : process.platform === "win32"
        ? `start "" "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv);
  const rt = new CyberStarRuntime({ dataDir: opts.dataDir });

  if (opts.command === "doctor") {
    try {
      const cfg = rt.configManager.config;
      const report = {
        version: CYBERSTAR_VERSION,
        runtime: `Node ${process.version}`,
        dataDir: rt.dataDir,
        feishuConfigured: rt.feishu.isConfigured(),
        feishuCanSend: rt.feishu.canSend(),
        aiReady: rt.ai.isReady(),
        macDiagnostics: diagnoseMacosDb(
          cfg.macWechat.dbPathOverride,
          cfg.macWechat.bundleIds,
        ),
      };
      console.log(JSON.stringify(report, null, 2));
    } finally {
      rt.storage.close();
    }
    return;
  }

  if (opts.command === "test-feishu") {
    try {
      const msgId = await rt.feishu.sendTestMessage();
      console.log(`飞书测试卡片发送成功！messageId=${msgId}`);
    } catch (err) {
      console.error(`发送失败：${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    } finally {
      rt.storage.close();
    }
    return;
  }

  // Default: serve
  await rt.start();
  const app = createApp(rt);
  const host = opts.host || rt.configManager.config.server.host;
  const port = opts.port || rt.configManager.config.server.port;
  const url = `http://${host}:${port}`;

  const server = serve({ fetch: app.fetch, hostname: host, port }, () => {
    console.log(
      `\n  CyberStar v${CYBERSTAR_VERSION} (TypeScript) 已启动：${url}\n  本地数据目录：${rt.dataDir}\n`,
    );
    if (opts.openBrowser) {
      openUrlInBrowser(url);
    }
  });

  const shutdown = async () => {
    console.log("\n正在停止 CyberStar...");
    server.close();
    await rt.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
