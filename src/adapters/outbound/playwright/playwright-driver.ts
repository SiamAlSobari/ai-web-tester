import path from 'node:path';
import fs from 'node:fs/promises';
import { chromium, firefox, webkit, devices, type Browser, type BrowserContext, type Page, type Locator, type CDPSession } from 'playwright';
import {
  IBrowserDriver,
  LaunchOptions,
  InteractiveScanResult,
  PagePerformanceMetrics,
  MockRouteOptions,
  CrawlPageData,
} from '../../../domain/interfaces/browser-driver.interface.js';
import { ITelemetryObserver } from '../../../domain/interfaces/telemetry-observer.interface.js';
import { A11yAuditResult } from '../../../domain/entities/a11y.entity.js';
import { ElementRef } from '../../../domain/value-objects/element-ref.vo.js';
import { ElementNotFoundError, NavigationTimeoutError, ActionExecutionError } from '../../../shared/errors/domain-errors.js';
import { ProcessGuard } from '../../../shared/guards/process-guard.js';
import { A11yAuditor } from '../a11y/a11y-auditor.js';
import { VisualDiffEngine } from '../visual-diff/visual-diff.js';
import type { SecurityConfig } from '../../../shared/config/security.js';
import { scanPageInteractiveElements } from './element-scanner.js';
import { fillPageForm } from './smart-form-filler.js';
import { applyCdpNetworkProfile, registerRouteMock, unregisterRouteMock } from './network-controller.js';

export class PlaywrightDriver implements IBrowserDriver {
  private browser: Browser | null = null;
  private browserName: 'chromium' | 'firefox' | 'webkit' = 'chromium';
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private cdpSession: CDPSession | null = null;
  private unregisterGuard: (() => void) | null = null;
  private tracingActive = false;
  private currentViewport: { width: number; height: number } | null = null;
  private readonly a11yAuditor = new A11yAuditor();
  private readonly visualDiff = new VisualDiffEngine();

  // In-memory mapping of active refId to Playwright Locator
  private readonly locatorCache: Map<number, Locator> = new Map();
  private readonly elementRefCache: Map<number, ElementRef> = new Map();

  createIsolatedInstance(): IBrowserDriver {
    return new PlaywrightDriver();
  }

  async launch(options?: LaunchOptions): Promise<void> {
    if (this.browser && this.page) return;

    const isHeadless = options?.headless ?? true;
    this.browserName = options?.browser ?? 'chromium';
    const browserType = this.browserName === 'firefox' ? firefox : this.browserName === 'webkit' ? webkit : chromium;
    this.browser = await browserType.launch({
      headless: isHeadless,
      slowMo: isHeadless ? 0 : 50,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });

    let contextOptions: Parameters<Browser['newContext']>[0] = {
      viewport: options?.viewport ?? { width: 1280, height: 720 },
      ignoreHTTPSErrors: true,
    };
    if (options?.recordVideo) {
      contextOptions.recordVideo = {
        dir: options.recordVideo.dir ?? path.resolve(process.cwd(), 'artifacts', 'videos'),
        size: options.recordVideo.size,
      };
    }
    if (options?.recordHar) {
      contextOptions.recordHar = {
        path: options.recordHar.path ?? path.resolve(process.cwd(), 'artifacts', 'har', `har-${Date.now()}.har`),
        mode: options.recordHar.mode ?? 'full',
      };
    }

    if (options?.device && devices[options.device]) {
      contextOptions = {
        ...contextOptions,
        ...devices[options.device],
      };
    }

    if (options?.storageState) {
      contextOptions.storageState = options.storageState;
    }

    this.context = await this.browser.newContext(contextOptions);

    const deviceEntry = options?.device ? devices[options.device] : undefined;
    const deviceViewport = deviceEntry?.viewport ? (deviceEntry.viewport as { width: number; height: number }) : undefined;
    this.currentViewport = contextOptions.viewport
      ? { width: (contextOptions.viewport as { width: number }).width, height: (contextOptions.viewport as { height: number }).height }
      : (deviceViewport as { width: number; height: number } | undefined) ?? { width: 1280, height: 720 };

    if (options?.replayHar) {
      await this.context.routeFromHAR(options.replayHar, { notFound: 'fallback' }).catch(() => {});
    }

    if (options?.recordTrace) {
      await this.context.tracing.start({ screenshots: true, snapshots: true, sources: true });
      this.tracingActive = true;
    }

    // Network Throttling simulation via CDP
    if (options?.networkProfile && options.networkProfile !== 'None') {
      const page = await this.context.newPage();
      this.page = page;
      this.cdpSession = await applyCdpNetworkProfile(page, this.cdpSession, options.networkProfile);
    } else {
      this.page = await this.context.newPage();
    }

    // Auto-track popups / multi-tabs
    this.context.on('page', (newPage) => {
      newPage.on('close', () => {
        if (this.page === newPage) {
          const pages = this.context?.pages() || [];
          this.page = pages[0] || null;
          this.locatorCache.clear();
          this.elementRefCache.clear();
        }
      });
    });

    if (options?.timeoutMs) {
      this.page.setDefaultTimeout(options.timeoutMs);
    }

    // Register cleanup hook
    this.unregisterGuard = ProcessGuard.register(async () => {
      await this.close();
    });
  }

  getPage(): Page | null {
    return this.page;
  }

  async navigate(url: string, timeoutMs = 30000): Promise<void> {
    await this.navigateAndCaptureStatus(url, timeoutMs);
  }

  async navigateAndCaptureStatus(url: string, timeoutMs = 30000): Promise<number> {
    this.ensureReady();
    try {
      let statusCode = 200;
      const response = await this.page!
        .goto(url, {
          waitUntil: 'load',
          timeout: timeoutMs,
        })
        .catch(async (err) => {
          await this.page!.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
          if (err instanceof Error && err.message.includes('Timeout')) {
            return null;
          }
          return null;
        });

      if (response) {
        statusCode = response.status();
      }

      // Allow network requests and SPA component hydration to settle
      await this.page!.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});

      // Short stabilization delay for DOM rendering
      await this.page!.waitForTimeout(200);

      this.locatorCache.clear();
      this.elementRefCache.clear();
      return statusCode;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      if (errorMsg.includes('Timeout')) {
        throw new NavigationTimeoutError(url, timeoutMs);
      }
      throw new ActionExecutionError('navigate', errorMsg, { url });
    }
  }

  async getPerformanceMetrics(): Promise<PagePerformanceMetrics> {
    this.ensureReady();
    try {
      return await this.page!.evaluate(() => {
        const navEntries = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
        const paintEntries = performance.getEntriesByType('paint') as PerformanceEntry[];
        const resourceEntries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];

        let ttfbMs = 0;
        let domContentLoadedMs = 0;
        let loadDurationMs = 0;
        let dnsMs = 0;
        let connectMs = 0;

        if (navEntries.length > 0 && navEntries[0]) {
          const nav = navEntries[0];
          dnsMs = Math.max(0, Math.round(nav.domainLookupEnd - nav.domainLookupStart));
          connectMs = Math.max(0, Math.round(nav.connectEnd - nav.connectStart));
          ttfbMs = Math.max(0, Math.round(nav.responseStart - nav.requestStart));
          domContentLoadedMs = Math.max(0, Math.round(nav.domContentLoadedEventEnd - nav.startTime));
          loadDurationMs = Math.max(0, Math.round(nav.loadEventEnd - nav.startTime));
        } else if (performance.timing) {
          const t = performance.timing;
          const start = t.navigationStart;
          dnsMs = Math.max(0, t.domainLookupEnd - t.domainLookupStart);
          connectMs = Math.max(0, t.connectEnd - t.connectStart);
          ttfbMs = Math.max(0, t.responseStart - t.requestStart);
          domContentLoadedMs = Math.max(0, t.domContentLoadedEventEnd - start);
          loadDurationMs = Math.max(0, t.loadEventEnd - start);
        }

        let fcpMs: number | undefined;
        const fcp = paintEntries.find((p) => p.name === 'first-contentful-paint');
        if (fcp) {
          fcpMs = Math.round(fcp.startTime);
        }

        const resourceCount = resourceEntries.length;
        let totalSize = 0;
        for (const r of resourceEntries) {
          totalSize += r.transferSize || 0;
        }

        return {
          dnsMs,
          connectMs,
          ttfbMs,
          domContentLoadedMs,
          loadDurationMs: loadDurationMs > 0 ? loadDurationMs : domContentLoadedMs,
          firstContentfulPaintMs: fcpMs,
          resourceCount,
          totalResourceSizeKb: Math.round(totalSize / 1024),
        };
      });
    } catch {
      return {};
    }
  }

  async scanInteractiveElements(): Promise<InteractiveScanResult> {
    this.ensureReady();
    return scanPageInteractiveElements(this.page!, this.locatorCache, this.elementRefCache);
  }

  async click(ref: number, timeoutMs = 10000): Promise<void> {
    const loc = this.getLocator(ref);
    try {
      await loc.scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => {});
      await loc.click({ timeout: timeoutMs });
    } catch (err: unknown) {
      throw new ActionExecutionError('click', err instanceof Error ? err.message : String(err), { ref });
    }
  }

  async fill(ref: number, text: string, timeoutMs = 10000): Promise<void> {
    const loc = this.getLocator(ref);
    try {
      await loc.scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => {});
      await loc.fill(text, { timeout: timeoutMs });
    } catch (err: unknown) {
      throw new ActionExecutionError('fill', err instanceof Error ? err.message : String(err), { ref, text });
    }
  }

  async hover(ref: number, timeoutMs = 10000): Promise<void> {
    const loc = this.getLocator(ref);
    try {
      await loc.scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => {});
      await loc.hover({ timeout: timeoutMs });
    } catch (err: unknown) {
      throw new ActionExecutionError('hover', err instanceof Error ? err.message : String(err), { ref });
    }
  }

  async press(key: string): Promise<void> {
    this.ensureReady();
    try {
      await this.page!.keyboard.press(key);
    } catch (err: unknown) {
      throw new ActionExecutionError('press', err instanceof Error ? err.message : String(err), { key });
    }
  }

  async selectOption(ref: number, value: string, timeoutMs = 10000): Promise<void> {
    const loc = this.getLocator(ref);
    try {
      await loc.selectOption(value, { timeout: timeoutMs });
    } catch (err: unknown) {
      throw new ActionExecutionError('selectOption', err instanceof Error ? err.message : String(err), { ref, value });
    }
  }

  async scroll(directionOrPixels?: string | number, ref?: number): Promise<void> {
    this.ensureReady();
    try {
      if (ref !== undefined) {
        const loc = this.getLocator(ref);
        await loc.scrollIntoViewIfNeeded({ timeout: 10000 });
        return;
      }

      if (typeof directionOrPixels === 'number') {
        await this.page!.evaluate((y) => window.scrollBy(0, y), directionOrPixels);
        return;
      }

      if (typeof directionOrPixels === 'string' && /^-?\d+(\.\d+)?$/.test(directionOrPixels.trim())) {
        const px = Number(directionOrPixels.trim());
        await this.page!.evaluate((y) => window.scrollBy(0, y), px);
        return;
      }

      const dir = (directionOrPixels || 'down').toLowerCase();
      switch (dir) {
        case 'up':
          await this.page!.evaluate(() => window.scrollBy(0, -600));
          break;
        case 'top':
          await this.page!.evaluate(() => window.scrollTo(0, 0));
          break;
        case 'bottom':
          await this.page!.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
          break;
        case 'down':
        default:
          await this.page!.evaluate(() => window.scrollBy(0, 600));
          break;
      }
    } catch (err: unknown) {
      throw new ActionExecutionError('scroll', err instanceof Error ? err.message : String(err), { directionOrPixels, ref });
    }
  }

  async uploadFile(ref: number, filePaths: string[], timeoutMs = 10000): Promise<void> {
    const loc = this.getLocator(ref);
    try {
      await loc.scrollIntoViewIfNeeded({ timeout: timeoutMs }).catch(() => {});
      await loc.setInputFiles(filePaths, { timeout: timeoutMs });
    } catch (err: unknown) {
      throw new ActionExecutionError('upload', err instanceof Error ? err.message : String(err), { ref, filePaths });
    }
  }

  async waitForDownload(triggerFn: () => Promise<void>, savePath?: string): Promise<string> {
    this.ensureReady();
    try {
      const downloadPromise = this.page!.waitForEvent('download', { timeout: 30000 });
      await triggerFn();
      const download = await downloadPromise;
      const targetDir = savePath ? path.dirname(savePath) : path.resolve(process.cwd(), 'artifacts', 'downloads');
      await fs.mkdir(targetDir, { recursive: true });
      const targetFile = savePath || path.join(targetDir, download.suggestedFilename());
      await download.saveAs(targetFile);
      return targetFile;
    } catch (err: unknown) {
      throw new ActionExecutionError('download', err instanceof Error ? err.message : String(err), { savePath });
    }
  }

  async saveStorageState(filepath: string): Promise<string> {
    this.ensureReady();
    try {
      await fs.mkdir(path.dirname(filepath), { recursive: true });
      await this.context!.storageState({ path: filepath });
      return filepath;
    } catch (err: unknown) {
      throw new ActionExecutionError('saveStorageState', err instanceof Error ? err.message : String(err), { filepath });
    }
  }

  async loadStorageState(filepath: string): Promise<void> {
    this.ensureReady();
    try {
      const raw = await fs.readFile(filepath, 'utf-8');
      const data = JSON.parse(raw) as {
        cookies?: Parameters<BrowserContext['addCookies']>[0];
        origins?: Array<{ origin: string; localStorage?: Array<{ name: string; value: string }> }>;
      };

      if (data.cookies && Array.isArray(data.cookies)) {
        await this.context!.addCookies(data.cookies);
      }

      if (data.origins && Array.isArray(data.origins) && data.origins.length > 0) {
        const origins = data.origins;
        await this.context!.addInitScript((entries) => {
          for (const entry of entries) {
            if (window.location.origin === entry.origin && Array.isArray(entry.localStorage)) {
              for (const item of entry.localStorage) {
                window.localStorage.setItem(item.name, item.value);
              }
            }
          }
        }, origins);

        const currentUrl = this.page!.url();
        if (currentUrl && currentUrl !== 'about:blank') {
          try {
            const currentOrigin = new URL(currentUrl).origin;
            const matching = origins.find((o) => o.origin === currentOrigin);
            if (matching?.localStorage) {
              await this.page!.evaluate((items) => {
                for (const item of items) {
                  window.localStorage.setItem(item.name, item.value);
                }
              }, matching.localStorage);
            }
          } catch {
            // ignore non-origin URLs
          }
        }
      }
    } catch (err: unknown) {
      throw new ActionExecutionError('loadStorageState', err instanceof Error ? err.message : String(err), { filepath });
    }
  }

  getPages(): Array<{ index: number; url: string; title: string; isActive: boolean }> {
    if (!this.context) return [];
    const pages = this.context.pages();
    return pages.map((p, idx) => ({
      index: idx,
      url: p.url(),
      title: '',
      isActive: p === this.page,
    }));
  }

  async switchPage(index: number): Promise<void> {
    if (!this.context) {
      throw new ActionExecutionError('switchPage', 'No active browser context.');
    }
    const pages = this.context.pages();
    if (index < 0 || index >= pages.length) {
      throw new ActionExecutionError('switchPage', `Tab index ${index} out of range (total tabs: ${pages.length})`);
    }
    const targetPage = pages[index];
    if (!targetPage) {
      throw new ActionExecutionError('switchPage', `Page at index ${index} not found.`);
    }
    this.page = targetPage;
    this.locatorCache.clear();
    this.elementRefCache.clear();
    await this.page.bringToFront().catch(() => {});
  }

  async stopTracing(tracePath: string): Promise<void> {
    if (this.context && this.tracingActive) {
      await fs.mkdir(path.dirname(tracePath), { recursive: true });
      await this.context.tracing.stop({ path: tracePath });
      this.tracingActive = false;
    }
  }

  // --- Hexagonal decoupling: advanced features via interface methods ---

  attachTelemetry(observer: ITelemetryObserver): void {
    if (this.page) {
      observer.attach(this.page);
    }
  }

  getRawPage(): unknown {
    return this.page;
  }

  getViewport(): { width: number; height: number } | null {
    if (this.page) {
      const vp = this.page.viewportSize();
      if (vp) return vp;
    }
    return this.currentViewport;
  }

  async routeMock(options: MockRouteOptions): Promise<void> {
    this.ensureReady();
    await registerRouteMock(this.page!, options);
  }

  async routeUnmock(urlPattern?: string): Promise<void> {
    this.ensureReady();
    await unregisterRouteMock(this.page!, urlPattern);
  }

  async auditA11y(): Promise<A11yAuditResult> {
    this.ensureReady();
    return this.a11yAuditor.audit(this.page!);
  }

  async getCrawlData(): Promise<CrawlPageData> {
    this.ensureReady();
    return this.page!.evaluate(() => {
      const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'));
      const hrefs = anchors.map((a) => a.href).filter((h) => h.startsWith('http'));
      const forms = Array.from(document.querySelectorAll<HTMLFormElement>('form'));
      const formsDetail = forms.map((f) => {
        const inputs = Array.from(f.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select'))
          .map((i) => i.name || i.id || i.getAttribute('placeholder') || i.type || 'field')
          .filter(Boolean);
        return {
          action: f.action || '',
          method: (f.method || 'GET').toUpperCase(),
          inputs,
        };
      });
      return { title: document.title, hrefs, forms: forms.length, formsDetail };
    });
  }

  async fillForm(options?: { formRef?: number; mode?: 'valid' | 'fuzz'; overrides?: Record<string, string> }): Promise<{ filledFields: Record<string, string>; message: string }> {
    this.ensureReady();
    return fillPageForm(this.page!, this.locatorCache, options);
  }

  async compareScreenshot(currentPath: string, baselinePath: string, threshold?: number): Promise<{ hasDiff: boolean; diffPercentage: number; message: string }> {
    const result = await this.visualDiff.compareScreenshots(currentPath, baselinePath, threshold);
    return { hasDiff: result.hasDiff, diffPercentage: result.diffPercentage, message: result.message };
  }

  async healthCheck(): Promise<{ alive: boolean; browser: string; version: string; pages: number; artifactsSizeKb: number }> {
    let totalBytes = 0;
    const sumDir = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await sumDir(full);
        } else {
          const st = await fs.stat(full).catch(() => null);
          if (st) totalBytes += st.size;
        }
      }
    };
    await sumDir(path.resolve(process.cwd(), 'artifacts')).catch(() => {});

    return {
      alive: this.isAlive(),
      browser: this.browser ? this.browserName : 'none',
      version: this.browser?.version() ?? 'unknown',
      pages: this.context?.pages().length ?? 0,
      artifactsSizeKb: Math.round(totalBytes / 1024),
    };
  }

  async waitForSelector(ref: number, state: 'visible' | 'hidden' | 'attached' | 'detached' = 'visible', timeoutMs = 10000): Promise<void> {
    const loc = this.getLocator(ref);
    await loc.waitFor({ state, timeout: timeoutMs });
  }

  getElementRef(ref: number): ElementRef | undefined {
    return this.elementRefCache.get(ref);
  }

  async extractValue(ref: number, attribute: 'text' | 'value' | 'html' | 'href' = 'text'): Promise<string> {
    const loc = this.getLocator(ref);
    switch (attribute) {
      case 'value':
        return (await loc.inputValue().catch(() => '')) ?? '';
      case 'html':
        return (await loc.innerHTML().catch(() => '')) ?? '';
      case 'href':
        return (await loc.getAttribute('href').catch(() => '')) ?? '';
      default:
        return (await loc.innerText().catch(() => ''))?.trim() ?? '';
    }
  }

  async apiRequest(options: { method: string; url: string; body?: string | Record<string, unknown>; headers?: Record<string, string> }): Promise<{ status: number; body: string }> {
    this.ensureReady();
    const res = await this.page!.request.fetch(options.url, {
      method: options.method,
      headers: options.headers,
      data: typeof options.body === 'object' ? JSON.stringify(options.body) : options.body,
    });
    const body = await res.text().catch(() => '');
    return { status: res.status(), body };
  }

  async checkAssertionState(
    ref: number,
    kind: 'visible' | 'hidden' | 'enabled' | 'disabled' | 'checked' | 'text' | 'contains' | 'value',
    timeoutMs = 10000
  ): Promise<{ found: boolean; visible?: boolean; disabled?: boolean; checked?: boolean; text?: string; value?: string }> {
    const loc = this.locatorCache.get(ref);
    if (!loc) return { found: false };

    const elRef = this.elementRefCache.get(ref);
    switch (kind) {
      case 'visible':
      case 'hidden': {
        const visible = await loc.isVisible({ timeout: timeoutMs }).catch(() => false);
        return { found: true, visible };
      }
      case 'enabled':
      case 'disabled': {
        const disabled = await loc.isDisabled({ timeout: timeoutMs }).catch(() => elRef?.disabled ?? false);
        return { found: true, disabled };
      }
      case 'checked': {
        const checked = await loc.isChecked({ timeout: timeoutMs }).catch(() => elRef?.checked ?? false);
        return { found: true, checked };
      }
      case 'text':
      case 'contains': {
        const text = ((await loc.innerText({ timeout: timeoutMs })) ?? '').trim();
        return { found: true, text };
      }
      case 'value': {
        const value = (await loc.inputValue({ timeout: timeoutMs })) ?? '';
        return { found: true, value };
      }
      default:
        return { found: true };
    }
  }

  async runFallbackAction(
    selectors: string[],
    actionType: string,
    options?: { value?: string; filePaths?: string[]; timeoutMs?: number }
  ): Promise<boolean> {
    if (!this.page || this.page.isClosed()) return false;
    const timeout = options?.timeoutMs ?? 5000;

    for (const selector of selectors) {
      try {
        const loc = this.page.locator(selector).first();
        await loc.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
        await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});

        if (actionType === 'click') {
          await loc.click({ timeout });
          return true;
        }
        if (actionType === 'fill') {
          await loc.fill(options?.value ?? '', { timeout });
          return true;
        }
        if (actionType === 'select') {
          if (options?.value !== undefined) {
            await loc.selectOption(options.value, { timeout });
            return true;
          }
          continue;
        }
        if (actionType === 'hover') {
          await loc.hover({ timeout });
          return true;
        }
        if (actionType === 'upload' && options?.filePaths) {
          await loc.setInputFiles(options.filePaths, { timeout });
          return true;
        }
        if (actionType === 'press' && options?.value) {
          await loc.press(options.value, { timeout });
          return true;
        }
        if (actionType === 'check') {
          await loc.check({ timeout });
          return true;
        }
        if (actionType === 'uncheck') {
          await loc.uncheck({ timeout });
          return true;
        }
      } catch {
        // try next fallback selector
      }
    }
    return false;
  }

  async resolveSelectorRef(selectorOrAlias: string): Promise<number | undefined> {
    const trimmed = selectorOrAlias.trim();
    if (!trimmed) return undefined;
    if (/^\d+$/.test(trimmed)) {
      return Number(trimmed);
    }

    // 1. Check cached interactive elements by testId, id, nameAttr, role:name, or name
    const cleanId = trimmed.startsWith('#') ? trimmed.slice(1) : undefined;
    for (const [refId, el] of this.elementRefCache.entries()) {
      if (el.testId && (trimmed === el.testId || trimmed === `[data-testid="${el.testId}"]` || trimmed === `[data-testid=${el.testId}]`)) {
        return refId;
      }
      if (cleanId && el.id === cleanId) {
        return refId;
      }
      if (el.nameAttr && (trimmed === `[name="${el.nameAttr}"]` || trimmed === `[name=${el.nameAttr}]`)) {
        return refId;
      }
      if (trimmed.includes(':')) {
        const colonIdx = trimmed.indexOf(':');
        const rolePart = trimmed.slice(0, colonIdx).trim().toLowerCase();
        const namePart = trimmed.slice(colonIdx + 1).trim().toLowerCase();
        if (el.role.toLowerCase() === rolePart && el.name.toLowerCase() === namePart) {
          return refId;
        }
      }
      if (el.name && el.name.toLowerCase() === trimmed.toLowerCase()) {
        return refId;
      }
    }

    // 2. Fallback: evaluate arbitrary Playwright selector on page (works for non-interactive targets like div#result)
    if (this.page && !this.page.isClosed()) {
      try {
        const loc = this.page.locator(trimmed).first();
        const count = await loc.count().catch(() => 0);
        if (count > 0) {
          let maxRef = 0;
          for (const k of this.locatorCache.keys()) {
            if (k > maxRef) maxRef = k;
          }
          const newRef = maxRef + 1;
          const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => 'element');
          const role = await loc.evaluate((el) => el.getAttribute('role') || el.tagName.toLowerCase()).catch(() => tag);
          const text = ((await loc.innerText().catch(() => '')) ?? '').trim().slice(0, 80);

          this.locatorCache.set(newRef, loc);
          this.elementRefCache.set(
            newRef,
            new ElementRef({
              ref: newRef,
              role,
              name: text || trimmed,
              tag,
              selector: trimmed,
            })
          );
          return newRef;
        }
      } catch {
        // invalid selector syntax
      }
    }

    return undefined;
  }

  isTracingActive(): boolean {
    return this.tracingActive;
  }

  async saveTrace(tracePath: string): Promise<void> {
    await this.stopTracing(tracePath);
  }

  async captureScreenshot(filepath: string, fullPage = false): Promise<string> {
    this.ensureReady();
    // Path traversal guard — only allow inside workspace root
    const allowedRoot = path.resolve(process.cwd());
    const resolved = path.resolve(filepath);
    const rel = path.relative(allowedRoot, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new ActionExecutionError('screenshot', `Path traversal blocked: ${filepath}`, { filepath });
    }
    try {
      await fs.mkdir(path.dirname(resolved), { recursive: true });
      await this.page!.screenshot({ path: resolved, fullPage });
      return resolved;
    } catch (err: unknown) {
      throw new ActionExecutionError('screenshot', err instanceof Error ? err.message : String(err), { filepath });
    }
  }

  async captureScreenshotBase64(fullPage = false): Promise<string> {
    this.ensureReady();
    const buf = await this.page!.screenshot({ fullPage, type: 'png' });
    return buf.toString('base64');
  }

  setSecurityConfig(_config?: SecurityConfig): void {
    // Enforced at SessionManager / SitemapCrawler level; kept for interface symmetry.
  }

  getUrl(): string {
    return this.page?.url() ?? '';
  }

  async getTitle(): Promise<string> {
    return this.page?.title() ?? '';
  }

  async close(): Promise<void> {
    this.locatorCache.clear();
    this.elementRefCache.clear();

    if (this.unregisterGuard) {
      this.unregisterGuard();
      this.unregisterGuard = null;
    }

    if (this.cdpSession) {
      await this.cdpSession.detach().catch(() => {});
      this.cdpSession = null;
    }

    if (this.page) {
      await this.page.close().catch(() => {});
      this.page = null;
    }
    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = null;
    }
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }

  isAlive(): boolean {
    return this.browser !== null && this.page !== null && !this.page.isClosed();
  }

  private getLocator(ref: number): Locator {
    this.ensureReady();
    const loc = this.locatorCache.get(ref);
    if (!loc) {
      const elRef = this.elementRefCache.get(ref);
      throw new ElementNotFoundError(ref, elRef ? elRef.toPromptString() : undefined);
    }
    return loc;
  }

  private ensureReady(): void {
    if (!this.page || this.page.isClosed()) {
      throw new ActionExecutionError('session', 'Browser page is not opened or active.');
    }
  }
}
