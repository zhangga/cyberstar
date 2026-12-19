import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { checkPublicText, realIdShape } from "./public-content.mjs";

// Run before npm ci, without third-party dependencies or network access.
function report(location, problem) {
  console.error(`${location}: ${problem}`);
  process.exitCode = 1;
}

// npm can substitute a configured mirror even for a lockfile pointing to npmjs.org.
const registry = "https://registry.npmjs.org/";
function checkRegistry(file, text) {
  const settings = text.split("\n").map(line => line.trim()).filter(line => line && !/^[#;]/.test(line));
  if (settings.length !== 1 || settings[0] !== `registry=${registry}`) {
    report(file, "Keep only the public npm registry in .npmrc");
  }
}

function checkLock(file, text) {
  const { packages } = JSON.parse(text);
  for (const [name, pkg] of Object.entries(packages)) {
    if (!name || (pkg.inBundle && !pkg.resolved)) continue;
    if (!pkg.resolved?.startsWith(registry)) {
      report(file, "Expected an npmjs.org tarball URL");
      break;
    }
  }
}

const inputs = new Map([
  [".npmrc", checkRegistry],
  ["package-lock.json", checkLock],
  ["promo/package-lock.json", checkLock],
]);
for (const [file, check] of inputs) check(file, readFileSync(file, "utf8"));

// Walk only the ancestry being published, once per distinct blob. Other local branches
// may intentionally use a different registry and must not be part of this check.
if (process.argv.includes("--history")) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (git("rev-parse", "--is-shallow-repository").trim() !== "false") {
    throw new Error("Full history required for --history");
  }
  const objects = git("rev-list", "--objects", "--full-history", "HEAD", "--", ...inputs.keys());
  for (const row of objects.split("\n")) {
    const [oid, path] = row.split(" ");
    const check = inputs.get(path);
    if (check) check(path + " (blob " + oid.slice(0, 10) + ")", git("cat-file", "blob", oid));
  }
}

for (const dir of ["src", "public", "promo/src"]) {
  for (const entry of readdirSync(dir, { recursive: true })) {
    if (!/\.(?:tsx?|js|json|css|svg|html)$/.test(entry)) continue;
    const file = join(dir, entry);
    checkPublicText(file, readFileSync(file, "utf8"));
  }
}

// Use reserved domains for fixtures unless a test needs a specific public host.
const fixtureHosts = new Set([
  "localhost", "127.0.0.1", "169.254.169.254", "1.1.1.1", "93.184.216.34",
  "en.wikipedia.org", "notion.so",
  "x.com", "twitter.com", "mobile.twitter.com", "publish.x.com",
  "feishu.cn", "www.feishu.cn", "project.feishu.cn", "accounts.feishu.cn", "accounts.larkoffice.com",
  "applink.feishu.cn", "applink.larksuite.com", "acme.feishu.cn", "acme.larkoffice.com",
]);
// Only the link rejection tests need these enterprise, local, redirect and DNS
// targets. Match the exact literals without allowing private ranges or suffixes.
const blockedLinkFixtures = new Set([
  "https://meego.feishu.cn", "https://code.byted.org",
  "http://localhost.", "https://10.0.0.1", "http://[::ffff:127.0.0.1]", "http://internal", "https://site.local",
  "http://192.168.1.1", "10.1.2.3",
]);
const fixtureDomain = /(?:^|\.)(?:example\.(?:com|net|org)|example|invalid|test)$/;
const documentationIp = /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/;
// Chat samples can contain bare names or IP addresses without a URL scheme.
const hostLiteral = /\bhttps?:\/\/[^\s"'`\\/?#<>()]+|\b(?:[a-z0-9-]+\.)+(?:com|net|org|cn|internal)\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/gi;

for (const entry of readdirSync("tests", { recursive: true })) {
  if (!/\.(?:tsx?|json)$/.test(entry)) continue;
  const file = join("tests", entry);
  const lines = readFileSync(file, "utf8").split("\n");
  for (const [i, line] of lines.entries()) {
    if (realIdShape.test(line)) report(`${file}:${i + 1}`, "Use an obviously synthetic fixture ID");
    for (const [literal] of line.matchAll(hostLiteral)) {
      if (entry === "linkAndCardParsing.test.ts" && blockedLinkFixtures.has(literal)) continue;
      const host = URL.parse(literal.includes("://") ? literal : `https://${literal}`)?.hostname;
      if (!fixtureHosts.has(host) && !fixtureDomain.test(host) && !documentationIp.test(host)) {
        report(`${file}:${i + 1}`, "Use an example domain or a reviewed public test host");
      }
    }
  }
}
