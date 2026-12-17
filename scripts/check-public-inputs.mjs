import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Run before npm ci, without third-party dependencies or network access.
function report(location, problem) {
  console.error(`${location}: ${problem}`);
  process.exitCode = 1;
}

// npm can substitute a configured mirror even for a lockfile pointing to npmjs.org.
const registry = "https://registry.npmjs.org/";
const registrySettings = readFileSync(".npmrc", "utf8").split("\n")
  .map(line => line.trim())
  .filter(line => /^(?:@[^:\s]+:)?registry\s*=/i.test(line));
if (registrySettings.length !== 1 || registrySettings[0] !== `registry=${registry}`) {
  report(".npmrc", "Keep the public npm registry as the only registry");
}

for (const file of ["package-lock.json", "promo/package-lock.json"]) {
  const { packages } = JSON.parse(readFileSync(file, "utf8"));
  for (const [name, pkg] of Object.entries(packages)) {
    if (!name || (pkg.inBundle && !pkg.resolved)) continue;
    if (!pkg.resolved?.startsWith(registry)) {
      report(`${file} (${name})`, "Expected an npmjs.org tarball URL");
    }
  }
}

// Use reserved domains for fixtures unless a test needs a specific public host.
const fixtureHosts = new Set([
  "localhost", "127.0.0.1", "169.254.169.254", "1.1.1.1", "93.184.216.34",
  "en.wikipedia.org", "notion.so",
  "feishu.cn", "www.feishu.cn", "project.feishu.cn", "accounts.feishu.cn", "accounts.larkoffice.com",
  "applink.feishu.cn", "applink.larksuite.com", "acme.feishu.cn", "acme.larkoffice.com",
]);
const fixtureDomain = /(?:^|\.)(?:example\.(?:com|net|org)|example|invalid|test)$/;
const documentationIp = /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/;
const realIdShape = /\bIT\d{6,}\b|\buserKey["']?\s*:\s*["']\d{16,}|\btbl[a-z0-9]{13,}\b|(?:\bbase=|\/(?:base|docx|wiki|sheets)\/)[a-z0-9]{20,}|\/detail\/\d{9,}/i;
// Chat samples can contain bare names or IP addresses without a URL scheme.
const hostLiteral = /\bhttps?:\/\/[^\s"'`\\/?#<>()]+|\b(?:[a-z0-9-]+\.)+(?:com|net|org|cn|internal)\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/gi;

for (const entry of readdirSync("tests", { recursive: true })) {
  if (!/\.(?:tsx?|json)$/.test(entry)) continue;
  const file = join("tests", entry);
  const lines = readFileSync(file, "utf8").split("\n");
  for (const [i, line] of lines.entries()) {
    if (realIdShape.test(line)) report(`${file}:${i + 1}`, "Use an obviously synthetic fixture ID");
    for (const [literal] of line.matchAll(hostLiteral)) {
      const host = URL.parse(literal.includes("://") ? literal : `https://${literal}`)?.hostname;
      if (!fixtureHosts.has(host) && !fixtureDomain.test(host) && !documentationIp.test(host)) {
        report(`${file}:${i + 1}`, "Use an example domain or a reviewed public test host");
      }
    }
  }
}
