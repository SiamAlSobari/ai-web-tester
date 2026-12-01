import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { SessionManager } from '../../src/application/session-manager.js';
import { ActionExecutor } from '../../src/application/action-executor.js';
import { StateExtractor } from '../../src/application/state-extractor.js';
import { ScenarioRunner } from '../../src/application/scenario-runner/scenario-runner.js';
import { SitemapCrawler } from '../../src/application/crawler/sitemap-crawler.js';
import { PlaywrightDriver } from '../../src/adapters/outbound/playwright/playwright-driver.js';
import { PlaywrightTelemetryObserver } from '../../src/adapters/outbound/telemetry/telemetry-observer.js';
import { MarkdownReporter, HtmlReporter, JUnitReporter } from '../../src/adapters/outbound/reporter/index.js';
import { DashboardServer } from '../../src/adapters/inbound/ui/dashboard-server.js';
import { TestReport } from '../../src/domain/entities/test-report.entity.js';
import { Issue } from '../../src/domain/entities/issue.entity.js';
import { Session } from '../../src/domain/entities/session.entity.js';
import { ElementRef } from '../../src/domain/value-objects/element-ref.vo.js';
import { isUrlAllowed } from '../../src/shared/config/security.js';
import { setLogLevel, log } from '../../src/shared/logger/logger.js';
import type { IBrowserDriver } from '../../src/domain/interfaces/browser-driver.interface.js';

describe('Upgrades & Hardening Verification Suite', () => {
  const servers: http.Server[] = [];
  const managers: SessionManager[] = [];
  const dashboards: DashboardServer[] = [];
  const tempFiles: string[] = [];

  async function startServer(handler: http.RequestListener): Promise<string> {
    const srv = http.createServer(handler);
    servers.push(srv);
    return new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address() as { port: number };
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
  }

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      await m.closeAll().catch(() => {});
    }
    for (const d of dashboards.splice(0)) {
      await d.stop().catch(() => {});
    }
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const f of tempFiles.splice(0)) {
      await fs.rm(f, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('1. isolates multi-session concurrency on a single SessionManager', async () => {
    const baseUrl = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      if (req.url === '/app-a') {
        res.end(`<!DOCTYPE html><html><head><title>App A</title></head><body><button id="btn-a" onclick="console.error('ErrA')">Button A</button></body></html>`);
      } else {
        res.end(`<!DOCTYPE html><html><head><title>App B</title></head><body><button id="btn-b">Button B</button></body></html>`);
      }
    });

    const manager = new SessionManager(new PlaywrightDriver(), new PlaywrightTelemetryObserver(), new MarkdownReporter());
    managers.push(manager);

    const a = await manager.startSession({ url: `${baseUrl}/app-a`, sessionId: 'ses-a' });
    const b = await manager.startSession({ url: `${baseUrl}/app-b`, sessionId: 'ses-b' });

    expect(a.state.title).toBe('App A');
    expect(b.state.title).toBe('App B');
    expect(manager.listSessions().length).toBe(2);

    // Trigger console error only in session A
    await manager.executeAction({ type: 'click', ref: 1 }, 'ses-a');
    const inspectA = await manager.inspect('ses-a');
    const inspectB = await manager.inspect('ses-b');

    expect(inspectA.state.issues.some((i) => i.message.includes('ErrA'))).toBe(true);
    expect(inspectB.state.issues.some((i) => i.message.includes('ErrA'))).toBe(false);

    // Closing session A leaves session B active and functional
    await manager.closeSession('ses-a');
    expect(manager.listSessions().length).toBe(1);
    const clickB = await manager.executeAction({ type: 'click', ref: 1 }, 'ses-b');
    expect(clickB.action.status).toBe('PASSED');
    expect(clickB.state.title).toBe('App B');
  }, 45000);

  it('2. self-healing fill preserves the new value instead of emptying or reusing old value', async () => {
    let capturedFallbackValue: string | undefined;
    const elements = new Map<number, ElementRef>([
      [1, new ElementRef({ ref: 1, role: 'textbox', name: 'Email', tag: 'input', id: 'email-inp', value: 'old@example.com' })],
    ]);

    const mockDriver: IBrowserDriver = {
      launch: async () => {},
      navigate: async () => {},
      click: async () => {},
      fill: async () => {
        throw new Error('Detached element');
      },
      hover: async () => {},
      press: async () => {},
      selectOption: async () => {},
      scroll: async () => {},
      uploadFile: async () => {},
      waitForDownload: async () => '',
      saveStorageState: async () => '',
      loadStorageState: async () => {},
      getPages: () => [],
      switchPage: async () => {},
      scanInteractiveElements: async () => ({ url: 'http://localhost', title: 'Mock', ariaTreeSummary: '', elements }),
      getPerformanceMetrics: async () => ({}),
      captureScreenshot: async () => '',
      getUrl: () => 'http://localhost',
      getTitle: async () => 'Mock',
      close: async () => {},
      isAlive: () => true,
      getElementRef: (ref) => elements.get(ref),
      runFallbackAction: async (_selectors, actionType, options) => {
        if (actionType === 'fill') {
          capturedFallbackValue = options?.value;
          return true;
        }
        return false;
      },
    };

    const tel = new PlaywrightTelemetryObserver();
    const extractor = new StateExtractor(mockDriver, tel);
    const executor = new ActionExecutor(mockDriver, tel, extractor);
    const session = Session.create('http://localhost');
    session.updateState(await extractor.extractCurrentState());

    const res = await executor.execute(session, { type: 'fill', ref: 1, value: 'new-user@example.com' });
    expect(res.action.status).toBe('PASSED');
    expect(capturedFallbackValue).toBe('new-user@example.com');
  });

  it('3. fillForm respects formRef + overrides, records Action.value, and scroll parses numeric strings', async () => {
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!DOCTYPE html>
        <html>
          <body style="height: 2400px;">
            <form id="form-one">
              <input id="f1-email" name="email" type="email" />
              <input id="f1-name" name="name" type="text" />
            </form>
            <form id="form-two">
              <input id="f2-email" name="email" type="email" />
            </form>
          </body>
        </html>`);
    });

    const manager = new SessionManager(new PlaywrightDriver(), new PlaywrightTelemetryObserver(), new MarkdownReporter());
    managers.push(manager);

    const { state } = await manager.startSession({ url: baseUrl, headless: true });
    let f2EmailRef: number | undefined;
    for (const [ref, el] of state.elements.entries()) {
      if (el.id === 'f2-email') f2EmailRef = ref;
    }
    expect(f2EmailRef).toBeDefined();

    // Fill only form-two by passing a ref inside form-two + overrides
    const fillAction = await manager.executeAction({
      type: 'fill_form',
      ref: f2EmailRef,
      value: 'valid',
      overrides: { email: 'scoped-override@test.io' },
    });

    expect(fillAction.action.status).toBe('PASSED');
    expect(fillAction.action.value).toContain('scoped-override@test.io');

    const page = (manager.getDriver() as PlaywrightDriver).getPage()!;
    const f1Val = await page.locator('#f1-email').inputValue();
    const f2Val = await page.locator('#f2-email').inputValue();
    expect(f1Val).toBe('');
    expect(f2Val).toBe('scoped-override@test.io');

    // Numeric string scroll
    await manager.executeAction({ type: 'scroll', value: '350' });
    const scrollY = await page.evaluate(() => window.scrollY);
    expect(scrollY).toBeGreaterThanOrEqual(300);
  }, 30000);

  it('4. batch element scanner discovers and interacts with open Shadow DOM elements', async () => {
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!DOCTYPE html>
        <html>
          <head><title>Shadow DOM Host</title></head>
          <body>
            <div id="host"></div>
            <div id="output">initial</div>
            <script>
              const shadow = document.getElementById('host').attachShadow({ mode: 'open' });
              shadow.innerHTML = '<input id="shadow-input" placeholder="Shadow Field" /><button id="shadow-btn">Shadow Submit</button>';
              shadow.getElementById('shadow-btn').addEventListener('click', () => {
                document.getElementById('output').textContent = 'Shadow:' + shadow.getElementById('shadow-input').value;
              });
            </script>
          </body>
        </html>`);
    });

    const manager = new SessionManager(new PlaywrightDriver(), new PlaywrightTelemetryObserver(), new MarkdownReporter());
    managers.push(manager);

    const { state } = await manager.startSession({ url: baseUrl, headless: true });
    let inputRef: number | undefined;
    let btnRef: number | undefined;
    for (const [ref, el] of state.elements.entries()) {
      if (el.id === 'shadow-input') inputRef = ref;
      if (el.id === 'shadow-btn') btnRef = ref;
    }

    expect(inputRef).toBeDefined();
    expect(btnRef).toBeDefined();

    await manager.executeAction({ type: 'fill', ref: inputRef, value: 'hello-shadow' });
    await manager.executeAction({ type: 'click', ref: btnRef });

    const page = (manager.getDriver() as PlaywrightDriver).getPage()!;
    const outText = await page.locator('#output').innerText();
    expect(outText).toBe('Shadow:hello-shadow');
  }, 30000);

  it('5. loadStorageState restores origins localStorage and healthCheck reports accurate browser & KB size', async () => {
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!DOCTYPE html><html><head><title>Auth Origin</title></head><body><h1>Origin</h1></body></html>`);
    });

    const origin = new URL(baseUrl).origin;
    const tempAuth = path.join(os.tmpdir(), `auth-origins-${Date.now()}.json`);
    tempFiles.push(tempAuth);
    await fs.writeFile(
      tempAuth,
      JSON.stringify({
        cookies: [{ name: 'sid', value: 'abc', domain: '127.0.0.1', path: '/' }],
        origins: [{ origin, localStorage: [{ name: 'theme', value: 'obsidian' }] }],
      }),
      'utf-8'
    );

    const driver = new PlaywrightDriver();
    const manager = new SessionManager(driver, new PlaywrightTelemetryObserver(), new MarkdownReporter());
    managers.push(manager);

    await manager.startSession({ url: baseUrl, headless: true });
    await driver.loadStorageState(tempAuth);

    const lsVal = await driver.getPage()!.evaluate(() => window.localStorage.getItem('theme'));
    expect(lsVal).toBe('obsidian');

    const health = await driver.healthCheck();
    expect(health.alive).toBe(true);
    expect(health.browser).toBe('chromium');
    expect(typeof health.artifactsSizeKb).toBe('number');
  }, 30000);

  it('6. ScenarioRunner resolves semantic selectors (#id, [data-testid]) and runs data rows concurrently', async () => {
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!DOCTYPE html>
        <html>
          <head><title>Semantic Scenario</title></head>
          <body>
            <input id="email" type="text" />
            <button data-testid="submit-btn" onclick="document.getElementById('result').textContent = 'OK:' + document.getElementById('email').value;">Go</button>
            <div id="result">pending</div>
          </body>
        </html>`);
    });

    const manager = new SessionManager(new PlaywrightDriver(), new PlaywrightTelemetryObserver(), new MarkdownReporter());
    managers.push(manager);
    const runner = new ScenarioRunner(manager);

    const uniqueTitle = `Semantic Concurrent ${Date.now()}`;
    const res = await runner.run({
      name: uniqueTitle,
      baseUrl,
      headless: true,
      concurrency: 2,
      data: [{ email: 'one@test.com' }, { email: 'two@test.com' }],
      steps: [
        { fill: { ref: '#email', value: '{{email}}' } },
        { click: '[data-testid=submit-btn]' },
        { assert: { ref: '#result', kind: 'contains', expected: 'OK:{{email}}' } },
      ],
    });

    const safePrefix = uniqueTitle.replace(/[^a-z0-9-_]/gi, '_').toLowerCase();
    tempFiles.push(
      path.resolve(process.cwd(), 'test-reports', `${safePrefix}-row0.md`),
      path.resolve(process.cwd(), 'test-reports', `${safePrefix}-row1.md`)
    );

    expect(res.passed).toBe(true);
    expect(res.failures).toEqual([]);
    expect(res.stepsExecuted).toBe(6);
  }, 45000);

  it('7. TestReport fails on ASSERTION_FAILURE, MarkdownReporter renders security/slow warnings, and JUnit/HTML emit no stray .md', async () => {
    const secIssue = Issue.create('SECURITY_WARNING', 'CORS policy blocked request', 'http://localhost:3000');
    const slowIssue = Issue.create('SLOW_NETWORK_WARNING', '[Slow Network Request 2500ms] GET /api/slow', 'http://localhost:3000', {
      details: { durationMs: 2500, status: 200 },
    });
    const assertIssue = Issue.create('ASSERTION_FAILURE', 'Expected visible', 'http://localhost:3000');

    const report = TestReport.fromSession(
      'Security & Perf Audit',
      [],
      [secIssue, slowIssue, assertIssue],
      [],
      'http://localhost:3000',
      new Date().toISOString()
    );
    expect(report.status).toBe('FAILED');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-rep-'));
    tempFiles.push(tmpDir);

    const mdPath = path.join(tmpDir, 'audit.md');
    const mdRes = await new MarkdownReporter().generate(report, mdPath);
    expect(mdRes.content).toContain('Security & Policy Warnings');
    expect(mdRes.content).toContain('Slow Network & API Latency Warnings');

    // Verify generateReportWith writes only XML / HTML without creating a stray .md
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Report Isolation</title></head><body>OK</body></html>');
    });
    const manager = new SessionManager(new PlaywrightDriver(), new PlaywrightTelemetryObserver(), new MarkdownReporter());
    managers.push(manager);
    await manager.startSession({ url: baseUrl, headless: true });

    const junitOut = path.join(tmpDir, 'only-junit.xml');
    const htmlOut = path.join(tmpDir, 'only-html.html');
    await manager.generateReportWith(new JUnitReporter(), { outputPath: junitOut });
    await manager.generateReportWith(new HtmlReporter(), { outputPath: htmlOut });

    const files = await fs.readdir(tmpDir);
    expect(files).toContain('only-junit.xml');
    expect(files).toContain('only-html.html');
    expect(files.filter((f) => f.endsWith('.md'))).toEqual(['audit.md']);
  }, 30000);

  it('8. enforces SSRF protocol/metadata guards, safe logger, dashboard hardening, and crawler 404 tracking', async () => {
    // SSRF checks
    expect(isUrlAllowed('about:blank').allowed).toBe(true);
    expect(isUrlAllowed('file:///etc/passwd').allowed).toBe(false);
    expect(isUrlAllowed('javascript:alert(1)').allowed).toBe(false);
    expect(isUrlAllowed('http://169.254.169.254/latest/meta-data').allowed).toBe(false);
    expect(isUrlAllowed('http://0.0.0.0:8080', { blockPrivateNetwork: true }).allowed).toBe(false);
    expect(isUrlAllowed('http://[::1]:3000', { blockPrivateNetwork: true }).allowed).toBe(false);
    expect(isUrlAllowed('http://localhost:3000').allowed).toBe(true);

    // Logger does not crash without pino-pretty
    expect(() => {
      setLogLevel('debug');
      log.debug('safe stderr log test');
      setLogLevel('info');
    }).not.toThrow();

    // Dashboard hardening (localhost origin CORS, sibling path guard, full report endpoint)
    const tmpDash = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-dash-'));
    tempFiles.push(tmpDash);
    const reportsDir = path.join(tmpDash, 'reports');
    const artifactsDir = path.join(tmpDash, 'artifacts');
    const siblingArtifactsDir = path.join(tmpDash, 'artifacts-secret');
    await fs.mkdir(reportsDir, { recursive: true });
    await fs.mkdir(artifactsDir, { recursive: true });
    await fs.mkdir(siblingArtifactsDir, { recursive: true });
    await fs.writeFile(path.join(siblingArtifactsDir, 'secret.txt'), 'top-secret', 'utf-8');
    const longReport = 'status: "PASSED"\n' + 'A'.repeat(9000);
    await fs.writeFile(path.join(reportsDir, 'long-report.md'), longReport, 'utf-8');

    const dashboard = new DashboardServer({ reportsDir, artifactsDir });
    dashboards.push(dashboard);
    const { url } = await dashboard.start(0, '127.0.0.1');

    const evilOriginRes = await fetch(`${url}/api/reports`, { headers: { Origin: 'https://evil.com' } });
    expect(evilOriginRes.headers.get('access-control-allow-origin')).toBeNull();

    const localOriginRes = await fetch(`${url}/api/reports`, { headers: { Origin: 'http://localhost:3000' } });
    expect(localOriginRes.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');

    const travRes = await fetch(`${url}/artifacts/..%2Fartifacts-secret%2Fsecret.txt`);
    expect(travRes.status).toBe(403);

    const fullRepRes = await fetch(`${url}/api/report/long-report.md`);
    expect(fullRepRes.status).toBe(200);
    expect((await fullRepRes.text()).length).toBe(longReport.length);

    // Crawler 404 capture
    const crawlUrl = await startServer((req, res) => {
      if (req.url === '/missing') {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Home</title></head><body><a href="/missing">Broken</a></body></html>');
    });

    const crawlDriver = new PlaywrightDriver();
    try {
      const crawler = new SitemapCrawler(crawlDriver, new PlaywrightTelemetryObserver());
      const crawlRes = await crawler.crawl(crawlUrl, { maxDepth: 2, maxPages: 5 });
      expect(crawlRes.brokenLinks.some((b) => b.url.endsWith('/missing') && b.status === 404)).toBe(true);
    } finally {
      await crawlDriver.close().catch(() => {});
    }
  }, 30000);
});
