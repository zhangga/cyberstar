import { spawn } from "node:child_process";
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

function sanitizeHost(raw: string): string {
  const host = raw.trim();
  if (!host || !/^[A-Za-z0-9.:\[\]-]{1,128}$/.test(host)) {
    throw new Error(`无效监听地址 host: ${host}`);
  }
  return host;
}

function formatBrowserUrl(host: string, port: number): string {
  const cleanHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const formattedHost =
    cleanHost.includes(":") && !cleanHost.startsWith("[") ? `[${cleanHost}]` : cleanHost;
  return `http://${formattedHost}:${port}`;
}

function openUrlInBrowser(url: string): void {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
    const safeUrl = parsed.toString();
    const child =
      process.platform === "darwin"
        ? spawn("open", [safeUrl], { stdio: "ignore", detached: true })
        : process.platform === "win32"
          ? spawn("rundll32.exe", ["url.dll,FileProtocolHandler", safeUrl], {
              stdio: "ignore",
              detached: true,
              windowsHide: true,
            })
          : spawn("xdg-open", [safeUrl], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Ignore browser launch errors
  }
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
  const host = sanitizeHost(opts.host || rt.configManager.config.server.host);
  const rawPort = opts.port ?? rt.configManager.config.server.port;
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new Error(`无效监听端口 port: ${rawPort}`);
  }
  const port = rawPort;
  const url = formatBrowserUrl(host, port);

  await rt.start();
  const app = createApp(rt);

  let server: ReturnType<typeof serve>;
  try {
    server = serve({ fetch: app.fetch, hostname: host, port }, () => {
      console.log(
        `\n  CyberStar v${CYBERSTAR_VERSION} (TypeScript) 已启动：${url}\n  本地数据目录：${rt.dataDir}\n`,
      );
      if (opts.openBrowser) {
        openUrlInBrowser(url);
      }
    });
  } catch (err) {
    await rt.stop().catch(() => {});
    throw err;
  }

  let shuttingDown = false;
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("\n正在停止 CyberStar...");
    await new Promise<void>((resolve) => {
      const fallback = setTimeout(resolve, 3_000);
      try {
        server.close(() => {
          clearTimeout(fallback);
          resolve();
        });
      } catch {
        clearTimeout(fallback);
        resolve();
      }
    });
    try {
      await rt.stop();
    } catch (err) {
      console.error("[CyberStar] 停止时出现异常：", err);
    }
    process.exit(exitCode);
  };

  server.on("error", (err) => {
    console.error("[CyberStar] HTTP 服务启动失败：", err);
    void shutdown(1);
  });

  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  process.on("unhandledRejection", (reason) => {
    console.error("[CyberStar] UnhandledRejection:", reason);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
