import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import type {
  CopilotChatType,
  FeishuCopilotConfig,
  FeishuDomain,
  FeishuWebSenderStatus,
} from "../../shared/schemas.js";

export interface WebSendRequest {
  chatId?: string;
  chatName: string;
  senderName?: string;
  chatType: CopilotChatType;
  text: string;
  fillOnly?: boolean;
}

export interface WebSendResult {
  delivered: boolean;
  filledOnly: boolean;
  strategy: string;
  resolvedChatTitle: string;
  currentUrl: string;
}

export interface WebInspectResult {
  url: string;
  title: string;
  loggedIn: boolean;
  frameUrls: string[];
  headerCandidates: string[];
  composerCandidates: Array<{
    tag: string;
    role: string;
    className: string;
    placeholder: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }>;
  searchCandidates: Array<{
    tag: string;
    placeholder: string;
    ariaLabel: string;
    className: string;
  }>;
  probeSearch?: {
    query: string;
    activeTag: string;
    activePlaceholder: string;
    activeClass: string;
    matchedNodes: Array<{
      tag: string;
      role: string;
      className: string;
      text: string;
      x: number;
      y: number;
      width: number;
      height: number;
    }>;
  };
}

export function isFeishuLoginUrl(url: string): boolean {
  const lower = (url || "").toLowerCase();
  if (!lower || lower === "about:blank") return true;
  return (
    lower.includes("accounts.feishu.cn") ||
    lower.includes("accounts.larkoffice.com") ||
    lower.includes("accounts.larksuite.com") ||
    lower.includes("/accounts/page/login") ||
    lower.includes("/passport/") ||
    lower.includes("/sso/") ||
    lower.includes("/login")
  );
}

export function isFeishuMessengerUrl(url: string): boolean {
  const lower = (url || "").toLowerCase();
  if (!lower || isFeishuLoginUrl(lower)) return false;
  return (
    (lower.includes("feishu.cn") ||
      lower.includes("larkoffice.com") ||
      lower.includes("larksuite.com")) &&
    (lower.includes("/messenger") || lower.includes("/next/messenger"))
  );
}

export function normalizeMatchText(s: string): string {
  return s
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function isExactChatHeaderMatch(header: string, targetName: string): boolean {
  const normTarget = normalizeMatchText(targetName);
  if (!normTarget) return false;
  const lines = header
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const normLine = normalizeMatchText(line);
    if (normLine === normTarget) return true;
    // Allow Feishu group header member-count suffix like "研发发布群 (18)" or "研发发布群（18）" or "研发发布群 18"
    const withoutCount = normalizeMatchText(
      line.replace(/\s*(?:[（(]\s*\d+\s*[）)]|\b\d{1,5})\s*$/, ""),
    );
    if (withoutCount && withoutCount === normTarget) return true;
  }
  return false;
}

export function selectBestChatMatch(
  candidates: Array<{ index: number; text: string }>,
  targetName: string,
): { index: number; text: string; matchType: "exact" | "line_exact" | "prefix" } | null {
  const needle = normalizeMatchText(targetName);
  if (!needle) return null;

  for (const c of candidates) {
    if (normalizeMatchText(c.text) === needle) {
      return { ...c, matchType: "exact" };
    }
  }
  for (const c of candidates) {
    const lines = c.text
      .split(/\r?\n/)
      .map((l) => normalizeMatchText(l))
      .filter(Boolean);
    if (lines.includes(needle)) {
      return { ...c, matchType: "line_exact" };
    }
  }
  for (const c of candidates) {
    const firstLine = normalizeMatchText(c.text.split(/\r?\n/)[0] ?? "");
    if (firstLine && (firstLine === needle || firstLine.startsWith(`${needle} `))) {
      return { ...c, matchType: "prefix" };
    }
  }
  return null;
}

function defaultMessengerUrl(domain: FeishuDomain, configuredUrl: string): string {
  const clean = configuredUrl.trim();
  if (clean) return clean;
  return domain === "lark"
    ? "https://www.larksuite.com/messenger/"
    : "https://www.feishu.cn/messenger/";
}

function resolveChannelCandidates(
  preferred: FeishuCopilotConfig["webBrowserChannel"],
): Array<"chrome" | "msedge"> {
  if (preferred === "chrome") return ["chrome", "msedge"];
  if (preferred === "msedge") return ["msedge", "chrome"];
  return ["chrome", "msedge"];
}

/**
 * Local persistent-browser automation sender for Feishu Web Messenger.
 * Used when enterprise tenants restrict OpenAPI `im:message.send_as_user`.
 * Strictly single-message, user-confirmed delivery with serialized execution lock.
 */
export class FeishuWebSender {
  readonly profileDir: string;

  private context: BrowserContext | null = null;
  private cdpBrowser: Browser | null = null;
  private page: Page | null = null;
  private state: FeishuWebSenderStatus["state"] = "closed";
  private loggedIn = false;
  private isHeadless = false;
  private currentUrl = "";
  private resolvedOrigin = "";
  private browserLabel = "";
  private lastError: string | null = null;
  private lastCheckedAt: string | null = null;
  private lastSentAt: string | null = null;
  private opChain: Promise<unknown> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly getCopilotConfig: () => FeishuCopilotConfig,
    private readonly getDomain: () => FeishuDomain,
  ) {
    this.profileDir = path.join(dataDir, "feishu-web-profile");
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  getStatus(): FeishuWebSenderStatus {
    return {
      state: this.state,
      loggedIn: this.loggedIn,
      headless: this.isHeadless,
      currentUrl: this.currentUrl,
      browserLabel: this.browserLabel,
      profileDir: this.profileDir,
      lastError: this.lastError,
      lastCheckedAt: this.lastCheckedAt,
      lastSentAt: this.lastSentAt,
    };
  }

  private isContextAlive(): boolean {
    if (!this.context) return false;
    try {
      // pages() throws if context is already closed
      this.context.pages();
      return true;
    } catch {
      return false;
    }
  }

  private async closeInternal(): Promise<void> {
    try {
      if (this.cdpBrowser) {
        await this.cdpBrowser.close();
      } else if (this.context) {
        await this.context.close();
      }
    } catch {
      // Ignore close errors
    } finally {
      this.resetHandles();
    }
  }

  private async ensureBrowserOpen(
    opts: { navigateIfBlank?: boolean; bringToFront?: boolean; headless?: boolean } = {},
  ): Promise<Page> {
    const cfg = this.getCopilotConfig();
    const targetUrl =
      this.resolvedOrigin
        ? `${this.resolvedOrigin}/next/messenger/`
        : defaultMessengerUrl(this.getDomain(), cfg.webMessengerUrl);

    const cdpUrl = cfg.webCdpUrl.trim();
    const wantHeadless = cdpUrl ? false : Boolean(opts.headless);

    // If an existing persistent browser is open in the opposite mode (headless vs visible),
    // close it cleanly first so Chrome's profile lock never collides.
    if (this.isContextAlive() && !cdpUrl && opts.headless !== undefined && this.isHeadless !== wantHeadless) {
      await this.closeInternal();
    }

    if (this.isContextAlive() && this.page && !this.page.isClosed()) {
      if (opts.bringToFront && !this.isHeadless) {
        await this.page.bringToFront().catch(() => {});
      }
      if (opts.navigateIfBlank && (!this.page.url() || this.page.url() === "about:blank")) {
        await this.page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
      }
      return this.page;
    }

    this.state = "launching";
    this.lastError = null;

    if (cdpUrl) {
      let browser: Browser;
      try {
        browser = await chromium.connectOverCDP(cdpUrl, { timeout: 15_000 });
      } catch (err) {
        this.state = "error";
        this.lastError = `连接 CDP 浏览器失败（${cdpUrl}）：${err instanceof Error ? err.message : String(err)}`;
        throw new Error(this.lastError);
      }
      this.cdpBrowser = browser;
      this.isHeadless = false;
      const existingContexts = browser.contexts();
      this.context = existingContexts[0] ?? (await browser.newContext({ viewport: null }));
      this.browserLabel = `CDP (${cdpUrl})`;
      browser.on("disconnected", () => {
        if (this.cdpBrowser === browser) {
          this.resetHandles();
        }
      });
    } else {
      fs.mkdirSync(this.profileDir, { recursive: true });
      const channels = resolveChannelCandidates(cfg.webBrowserChannel);
      let launched: BrowserContext | null = null;
      let lastLaunchErr: unknown = null;

      for (const ch of channels) {
        try {
          launched = await chromium.launchPersistentContext(this.profileDir, {
            channel: ch,
            headless: wantHeadless,
            viewport: wantHeadless ? { width: 1280, height: 860 } : null,
            args: [
              "--disable-blink-features=AutomationControlled",
              "--no-first-run",
              "--no-default-browser-check",
            ],
          });
          this.isHeadless = wantHeadless;
          const modeLabel = wantHeadless ? "后台无头静默" : "可见登录窗口";
          this.browserLabel =
            ch === "chrome"
              ? `Google Chrome (${modeLabel})`
              : `Microsoft Edge (${modeLabel})`;
          break;
        } catch (err) {
          lastLaunchErr = err;
        }
      }

      if (!launched) {
        this.state = "error";
        this.lastError = `无法启动本机 Chrome/Edge 浏览器：${lastLaunchErr instanceof Error ? lastLaunchErr.message : String(lastLaunchErr)}`;
        throw new Error(this.lastError);
      }

      this.context = launched;
      launched.on("close", () => {
        if (this.context === launched) {
          this.resetHandles();
        }
      });
    }

    const pages = this.context.pages();
    const existingFeishu = pages.find((p) => !p.isClosed() && isFeishuMessengerUrl(p.url()));
    this.page = existingFeishu ?? pages.find((p) => !p.isClosed()) ?? (await this.context.newPage());

    if (!isFeishuMessengerUrl(this.page.url())) {
      await this.page
        .goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 35_000 })
        .catch(() => {});
    }
    if (opts.bringToFront && !this.isHeadless) {
      await this.page.bringToFront().catch(() => {});
    }
    return this.page;
  }

  private resetHandles(): void {
    this.context = null;
    this.cdpBrowser = null;
    this.page = null;
    this.loggedIn = false;
    this.isHeadless = false;
    this.currentUrl = "";
    this.resolvedOrigin = "";
    this.state = "closed";
  }

  private async evaluateLoginState(page: Page): Promise<FeishuWebSenderStatus> {
    const url = page.url();
    this.currentUrl = url;
    this.lastCheckedAt = new Date().toISOString();

    if (isFeishuLoginUrl(url)) {
      this.loggedIn = false;
      this.state = "login_required";
      return this.getStatus();
    }

    if (isFeishuMessengerUrl(url)) {
      try {
        const parsed = new URL(url);
        this.resolvedOrigin = parsed.origin;
      } catch {
        // Ignore URL parse error
      }
      // Verify the page is not showing a login form / QR overlay
      const hasLoginUi = await page
        .evaluate(() => {
          const text = (document.body?.innerText || "").slice(0, 600);
          const hasQr = Boolean(document.querySelector('[class*="qr-login"], [class*="login-box"]'));
          return hasQr && (text.includes("扫码登录") || text.includes("手机号登录"));
        })
        .catch(() => false);

      this.loggedIn = !hasLoginUi;
      this.state = this.loggedIn ? "ready" : "login_required";
      this.lastError = null;
      return this.getStatus();
    }

    // On an intermediate landing page (e.g. www.feishu.cn or SSO redirect)
    this.loggedIn = false;
    this.state = "login_required";
    return this.getStatus();
  }

  /**
   * Open the visible persistent Feishu Web browser window for user login (or bring it to front).
   */
  async openForLogin(): Promise<FeishuWebSenderStatus> {
    return this.enqueue(async () => {
      const page = await this.ensureBrowserOpen({
        navigateIfBlank: true,
        bringToFront: true,
        headless: false,
      });
      await page.waitForTimeout(1200);
      return this.evaluateLoginState(page);
    });
  }

  /**
   * Switch cleanly to silent background headless mode (closes visible window, keeps saved login cookies).
   */
  async switchToHeadless(): Promise<FeishuWebSenderStatus> {
    return this.enqueue(async () => {
      const page = await this.ensureBrowserOpen({
        navigateIfBlank: true,
        bringToFront: false,
        headless: true,
      });
      await this.waitForMessengerShell(page, 12_000);
      const status = await this.evaluateLoginState(page);
      if (!status.loggedIn) {
        await this.closeInternal();
        this.state = "login_required";
        this.lastError = "无头后台模式检测到登录态失效，请先点击「打开飞书网页版登录」重新登录";
        return this.getStatus();
      }
      return status;
    });
  }

  /**
   * Check whether the persistent Feishu Web session is open and logged in.
   */
  async checkLoginStatus(opts: { launchIfClosed?: boolean; headless?: boolean } = {}): Promise<FeishuWebSenderStatus> {
    return this.enqueue(async () => {
      if (!this.isContextAlive() || !this.page || this.page.isClosed()) {
        if (!opts.launchIfClosed) {
          this.resetHandles();
          this.lastCheckedAt = new Date().toISOString();
          return this.getStatus();
        }
        const wantHeadless =
          opts.headless !== undefined ? opts.headless : this.getCopilotConfig().webHeadlessSend;
        const page = await this.ensureBrowserOpen({
          navigateIfBlank: true,
          bringToFront: false,
          headless: wantHeadless,
        });
        await page.waitForTimeout(1500);
        return this.evaluateLoginState(page);
      }
      return this.evaluateLoginState(this.page);
    });
  }

  /**
   * Diagnostic inspection of live Feishu Web DOM (helps verify selectors on enterprise tenants).
   */
  async inspectDom(opts: { probeSearch?: string } = {}): Promise<WebInspectResult> {
    return this.enqueue(async () => {
      const page = await this.ensureBrowserOpen({ navigateIfBlank: true, bringToFront: false });
      const status = await this.evaluateLoginState(page);
      const title = await page.title().catch(() => "");
      const frameUrls = page.frames().map((f) => f.url()).filter(Boolean);

      const diag = await page.evaluate(() => {
        const headerCandidates: string[] = [];
        const headerEls = document.querySelectorAll(
          'header, [class*="chatHeader"], [class*="chat-header"], [class*="title"], [data-testid*="header"]',
        );
        for (const el of Array.from(headerEls).slice(0, 25)) {
          const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
          if (txt && txt.length <= 80 && !headerCandidates.includes(txt)) {
            headerCandidates.push(txt);
          }
        }

        const composerCandidates: Array<{
          tag: string;
          role: string;
          className: string;
          placeholder: string;
          x: number;
          y: number;
          width: number;
          height: number;
        }> = [];
        const editables = document.querySelectorAll('[contenteditable="true"], textarea, [role="textbox"]');
        for (const el of Array.from(editables).slice(0, 20)) {
          const rect = el.getBoundingClientRect();
          if (rect.width < 20 || rect.height < 12) continue;
          composerCandidates.push({
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute("role") || "",
            className: String(el.className || "").slice(0, 120),
            placeholder: el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || "",
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          });
        }

        const searchCandidates: Array<{
          tag: string;
          placeholder: string;
          ariaLabel: string;
          className: string;
        }> = [];
        const inputs = document.querySelectorAll('input, [role="search"], [class*="search"]');
        for (const el of Array.from(inputs).slice(0, 25)) {
          const rect = el.getBoundingClientRect();
          if (rect.width < 20 || rect.height < 12) continue;
          const ph = el.getAttribute("placeholder") || "";
          const al = el.getAttribute("aria-label") || "";
          const cls = String(el.className || "").slice(0, 100);
          if (ph || al || cls.toLowerCase().includes("search")) {
            searchCandidates.push({
              tag: el.tagName.toLowerCase(),
              placeholder: ph,
              ariaLabel: al,
              className: cls,
            });
          }
        }

        return { headerCandidates, composerCandidates, searchCandidates };
      });

      let probeSearch: WebInspectResult["probeSearch"];
      if (opts.probeSearch?.trim() && status.loggedIn) {
        const q = opts.probeSearch.trim();
        const trigger = page.locator(".appNavbar-search-input, .appNavbar-search-input-wrapper").first();
        if (await trigger.isVisible().catch(() => false)) {
          await trigger.click();
        } else {
          await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
        }
        await page.waitForTimeout(700);
        await page.keyboard.insertText(q);
        await page.waitForTimeout(1500);

        probeSearch = await page.evaluate((query) => {
          const active = document.activeElement as HTMLElement | null;
          const lowerQ = query.toLowerCase();
          const matchedNodes: Array<{
            tag: string;
            role: string;
            className: string;
            text: string;
            x: number;
            y: number;
            width: number;
            height: number;
          }> = [];
          const all = document.querySelectorAll("div, li, a, button");
          for (const el of Array.from(all)) {
            if (matchedNodes.length >= 20) break;
            const rect = el.getBoundingClientRect();
            if (rect.width < 40 || rect.height < 20 || rect.height > 120) continue;
            const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
            if (!txt || txt.length > 100) continue;
            if (!txt.toLowerCase().includes(lowerQ)) continue;
            // Prefer leaf-ish result rows (not huge wrappers)
            if (el.children.length > 8) continue;
            matchedNodes.push({
              tag: el.tagName.toLowerCase(),
              role: el.getAttribute("role") || "",
              className: String(el.className || "").slice(0, 120),
              text: txt,
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            });
          }
          return {
            query,
            activeTag: active?.tagName.toLowerCase() || "",
            activePlaceholder: active?.getAttribute("placeholder") || "",
            activeClass: String(active?.className || "").slice(0, 120),
            matchedNodes,
          };
        }, q);

        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(200);
        await page.keyboard.press("Escape").catch(() => {});
      }

      return {
        url: status.currentUrl,
        title,
        loggedIn: status.loggedIn,
        frameUrls,
        ...diag,
        ...(probeSearch ? { probeSearch } : {}),
      };
    });
  }

  async close(): Promise<void> {
    await this.enqueue(async () => {
      await this.closeInternal();
    });
  }

  // ---- Chat navigation & composer interaction ----

  private async findComposer(page: Page): Promise<Locator | null> {
    const selectors = [
      '.zone-container.editor-kit-container.innerdocbody',
      '.lark-editor [contenteditable="true"]',
      '[class*="message-input"] [contenteditable="true"]',
      '[class*="MessageInput"] [contenteditable="true"]',
      '[class*="composer"] [contenteditable="true"]',
      '[data-testid*="editor"] [contenteditable="true"]',
      '.zone-container.editor-kit-container[contenteditable="true"]',
      '.zone-container.editor-kit-container',
      '[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"]',
    ];

    const vpHeight = page.viewportSize()?.height ?? (await page.evaluate(() => window.innerHeight).catch(() => 800));

    for (const sel of selectors) {
      const loc = page.locator(sel);
      const count = await loc.count().catch(() => 0);
      for (let i = count - 1; i >= 0; i -= 1) {
        const item = loc.nth(i);
        const visible = await item.isVisible().catch(() => false);
        if (!visible) continue;
        // Never pick the top search bar editor
        const inSearch = await item
          .evaluate((el) => Boolean(el.closest(".serp-search-bar, .serp-nav, .search-editor-focus, [class*='appNavbar']")))
          .catch(() => false);
        if (inSearch) continue;
        const box = await item.boundingBox().catch(() => null);
        if (!box || box.width < 120 || box.height < 16) continue;
        // Composer is always in the lower half of the chat pane
        if (box.y >= vpHeight * 0.4) {
          return item;
        }
      }
    }
    return null;
  }

  private async readActiveChatHeader(page: Page): Promise<string> {
    return page
      .evaluate(() => {
        const selectors = [
          '[class*="chatHeader"] [class*="title"]',
          '[class*="chat-header"] [class*="title"]',
          '[class*="ChatHeader"] [class*="title"]',
          '[data-testid*="chat-header"]',
          '.chat-title',
        ];
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          const txt = (el?.textContent || "").replace(/\s+/g, " ").trim();
          if (txt) return txt;
        }
        return "";
      })
      .catch(() => "");
  }

  private async waitForMessengerShell(page: Page, timeoutMs = 15_000): Promise<void> {
    // Wait for feed list items first (indicates WebSocket & chat list finished hydrating after cold launch)
    const feedReady = await page
      .locator(".a11y_feed_card_item, .zone-container.editor-kit-container.innerdocbody")
      .first()
      .waitFor({ state: "visible", timeout: Math.min(timeoutMs, 10_000) })
      .then(() => true)
      .catch(() => false);
    if (!feedReady) {
      await page
        .locator(".appNavbar-search-input")
        .first()
        .waitFor({ state: "visible", timeout: 5_000 })
        .catch(() => {});
    }
  }

  private async trySelectFromSidebar(page: Page, targetName: string): Promise<boolean> {
    const needle = normalizeMatchText(targetName);
    if (!needle) return false;

    const itemLocators = [
      ".a11y_feed_card_item",
      "[data-feed-id]",
      '[class*="feedCard"], [class*="feed-card"], [class*="FeedCard"]',
      '[role="listitem"]',
    ];

    for (const sel of itemLocators) {
      const list = page.locator(sel);
      const count = Math.min(await list.count().catch(() => 0), 40);
      const candidates: Array<{ index: number; text: string }> = [];
      for (let i = 0; i < count; i += 1) {
        const item = list.nth(i);
        const box = await item.boundingBox().catch(() => null);
        // Feed sidebar is on the left half of the viewport
        if (!box || box.x > 460 || box.height < 24) continue;
        const titleText = await item
          .evaluate((el) => {
            const clean = (s: string) => s.replace(/[\u200b-\u200d\ufeff]/g, "").trim();
            for (const ns of ['[class*="name"]', '[class*="title"]']) {
              const nameEl = el.querySelector(ns);
              const t = clean(nameEl?.textContent || "");
              if (t) return t;
            }
            return clean((el as HTMLElement).innerText || el.textContent || "");
          })
          .catch(() => "");
        if (titleText) candidates.push({ index: i, text: titleText });
      }
      const best = selectBestChatMatch(candidates, targetName);
      if (best) {
        await list.nth(best.index).click();
        await page.waitForTimeout(600);
        return true;
      }
    }
    return false;
  }

  private async tryOpenViaQuickSearch(page: Page, targetName: string): Promise<boolean> {
    const clean = targetName.trim();
    if (!clean) return false;

    const shortcut = process.platform === "darwin" ? "Meta+k" : "Control+k";
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(150);

    const navTrigger = page
      .locator(".appNavbar-search-input, .appNavbar-search-input-wrapper, [class*='search-bar'], [class*='searchBar']")
      .first();
    if (await navTrigger.isVisible().catch(() => false)) {
      await navTrigger.click();
    } else {
      await page.keyboard.press(shortcut);
    }
    await page.waitForTimeout(650);

    // Feishu Web uses EditorKit contenteditable (.serp-search-bar .editor-kit-container) or an <input>
    const searchEditor = page
      .locator(
        '.serp-search-bar .editor-kit-container, .search-editor-focus .editor-kit-container, .serp-search-bar [contenteditable="true"], input[placeholder*="搜索"], input[placeholder*="Search"]',
      )
      .first();

    if (!(await searchEditor.isVisible().catch(() => false))) {
      await page.keyboard.press("Escape").catch(() => {});
      return false;
    }
    await searchEditor.click();

    await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(clean);
    await page.waitForTimeout(1400);

    // Inspect visible search result cards (excluding top nav/search bar and background feed sidebar)
    const resultSelectors = [
      '[class*="-result-card"]',
      '.common-items-wrapper [class*="card"]',
      '.common-items-wrapper [class*="result"]',
      '[class*="search-result"] [class*="item"]',
      '[class*="searchResult"] [class*="item"]',
      '[role="listbox"] [role="option"]',
      '[class*="search"] [role="listitem"]',
    ];

    for (const sel of resultSelectors) {
      const items = page.locator(sel);
      const count = Math.min(await items.count().catch(() => 0), 25);
      if (count === 0) continue;

      const candidates: Array<{ index: number; text: string }> = [];
      for (let i = 0; i < count; i += 1) {
        const item = items.nth(i);
        const visible = await item.isVisible().catch(() => false);
        if (!visible) continue;
        const box = await item.boundingBox().catch(() => null);
        if (!box || box.y < 120 || box.height < 24 || box.height > 140) continue;
        const inSidebar = await item
          .evaluate((el) => Boolean(el.closest(".a11y_feed_card_item")))
          .catch(() => false);
        if (inSidebar) continue;
        const label = await item
          .evaluate((el) => {
            const clean = (s: string) => s.replace(/[\u200b-\u200d\ufeff]/g, "").trim();
            const prioritySelectors = [
              '[class*="info-name"]',
              '[class*="chat-name"]',
              '[class*="user-name"]',
              '[class*="group-name"]',
              '[class*="-name"]',
              '[class*="title"]',
            ];
            for (const s of prioritySelectors) {
              const found = el.querySelector(s);
              const t = clean(found?.textContent || "");
              if (t) return t;
            }
            return clean(el.textContent || "");
          })
          .catch(() => "");
        if (label) candidates.push({ index: i, text: label });
      }
      const best = selectBestChatMatch(candidates, clean);
      if (best) {
        await items.nth(best.index).click();
        await page.waitForTimeout(900);
        return true;
      }
    }

    // Close modal if no strict match was found so we NEVER accidentally press Enter on wrong chat
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(150);
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }

  private async tryOpenByChatIdUrl(
    page: Page,
    chatId: string,
    expectedTargetName?: string,
  ): Promise<boolean> {
    if (!chatId.startsWith("oc_")) return false;
    const origin =
      this.resolvedOrigin ||
      (this.getDomain() === "lark" ? "https://www.larksuite.com" : "https://www.feishu.cn");
    const directUrl = `${origin}/next/messenger/?openChatId=${encodeURIComponent(chatId)}`;
    try {
      await page.goto(directUrl, { waitUntil: "domcontentloaded", timeout: 25_000 });
    } catch {
      return false;
    }
    await page.waitForTimeout(1500);
    const composer = await this.findComposer(page);
    if (!composer) return false;
    if (expectedTargetName?.trim()) {
      const header = await this.readActiveChatHeader(page);
      if (header && !isExactChatHeaderMatch(header, expectedTargetName)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Send a confirmed reply message through the user's logged-in Feishu Web Messenger.
   */
  async sendMessageToChat(req: WebSendRequest): Promise<WebSendResult> {
    const cleanText = req.text.trim();
    if (!cleanText) {
      throw new Error("发送内容不能为空");
    }

    return this.enqueue(async () => {
      const prevState = this.state;
      this.state = "sending";
      this.lastError = null;

      try {
        const cfg = this.getCopilotConfig();
        // When `fillOnly` is requested, keep/use a visible window so the user can review & press Enter.
        // For actual sending, honor `webHeadlessSend` (silent background headless Chrome by default!).
        const wantHeadless = req.fillOnly ? false : cfg.webHeadlessSend;
        const page = await this.ensureBrowserOpen({
          navigateIfBlank: true,
          bringToFront: Boolean(req.fillOnly),
          headless: wantHeadless,
        });
        const status = await this.evaluateLoginState(page);
        if (!status.loggedIn) {
          if (this.isHeadless) {
            await this.closeInternal();
          }
          throw new Error(
            "飞书网页版尚未登录或登录已过期：请先在「飞书 AI 副驾」点击「打开飞书网页版登录」并完成登录",
          );
        }

        // Wait for Feishu Web SPA shell to finish mounting (critical on cold launches)
        await this.waitForMessengerShell(page, 15_000);

        const targetName = (req.chatType === "p2p" ? req.senderName || req.chatName : req.chatName).trim();
        let strategy = "";

        // Check if the target chat is already active (strict exact match, never substring .includes())
        const initialHeader = await this.readActiveChatHeader(page);
        if (targetName && isExactChatHeaderMatch(initialHeader, targetName)) {
          strategy = "active_chat";
        }

        // Strategy 1: Visible left feed list exact match (zero page reload)
        if (!strategy && targetName) {
          const picked = await this.trySelectFromSidebar(page, targetName);
          if (picked) strategy = "sidebar_match";
        }

        // Strategy 2: Feishu Web Quick Switcher strict match (with one cold-boot retry)
        if (!strategy && targetName) {
          let picked = await this.tryOpenViaQuickSearch(page, targetName);
          if (!picked) {
            await page.waitForTimeout(2000);
            picked = (await this.trySelectFromSidebar(page, targetName)) || (await this.tryOpenViaQuickSearch(page, targetName));
          }
          if (picked) strategy = "quick_search";
        }

        // Strategy 3: Direct openChatId URL navigation on tenant web messenger
        if (!strategy && req.chatId?.startsWith("oc_")) {
          const opened = await this.tryOpenByChatIdUrl(page, req.chatId, targetName);
          if (opened) strategy = "direct_chat_url";
        }

        if (!strategy) {
          throw new Error(
            `未能在飞书网页版中精确定位会话「${targetName || req.chatId || "未知"}」（为避免发错人已中止发送）`,
          );
        }

        const composer = await this.findComposer(page);
        if (!composer) {
          throw new Error("已切换会话，但未找到飞书网页版消息输入框，请检查会话是否可发言或先刷新网页版");
        }

        const activeHeader = await this.readActiveChatHeader(page);
        if (targetName && activeHeader && !isExactChatHeaderMatch(activeHeader, targetName)) {
          throw new Error(
            `会话校验未通过：目标为「${targetName}」，但当前激活窗口为「${activeHeader}」，为防止发错人已中止发送`,
          );
        }
        const resolvedChatTitle = activeHeader || targetName;

        // Focus composer, clear any leftover unsubmitted draft in CyberStar's isolated profile, and insert text safely
        await composer.click();
        await page.waitForTimeout(150);
        await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
        await page.keyboard.press("Backspace");
        const lines = cleanText.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          if (lines[i]) {
            await page.keyboard.insertText(lines[i]);
          }
          if (i < lines.length - 1) {
            await page.keyboard.press("Shift+Enter");
          }
        }
        await page.waitForTimeout(200);

        if (req.fillOnly) {
          this.state = "ready";
          return {
            delivered: false,
            filledOnly: true,
            strategy,
            resolvedChatTitle,
            currentUrl: page.url(),
          };
        }

        // Submit message with Enter
        await page.keyboard.press("Enter");
        await page.waitForTimeout(450);

        // Fallback: if composer still holds the text, look for an explicit Send button
        const remaining = ((await composer.innerText().catch(() => "")) || "").trim();
        if (remaining && normalizeMatchText(remaining) === normalizeMatchText(cleanText)) {
          const sendBtn = page
            .locator('button:has-text("发送"), button:has-text("Send"), [class*="send-btn"], [data-testid*="send"]')
            .first();
          if (await sendBtn.isVisible().catch(() => false)) {
            await sendBtn.click();
            await page.waitForTimeout(550);
          }
        }

        // Final delivery check: ensure composer was actually cleared after submit
        const afterSubmit = ((await composer.innerText().catch(() => "")) || "").trim();
        if (afterSubmit && normalizeMatchText(afterSubmit) === normalizeMatchText(cleanText)) {
          throw new Error(
            "消息已填入飞书网页版输入框但未被发出（请检查发送快捷键是否设为 Ctrl+Enter，或重新登录飞书网页版）",
          );
        }

        this.lastSentAt = new Date().toISOString();
        this.state = "ready";
        this.currentUrl = page.url();

        return {
          delivered: true,
          filledOnly: false,
          strategy,
          resolvedChatTitle,
          currentUrl: this.currentUrl,
        };
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        const curState = this.state as FeishuWebSenderStatus["state"];
        if (!this.loggedIn && curState === "login_required") {
          // Keep login_required state intact
        } else {
          this.state = this.loggedIn ? "ready" : prevState === "closed" ? "closed" : "error";
        }
        throw err;
      }
    });
  }
}
