import type { Page, ConsoleMessage, Response, Request } from 'playwright';
import { ITelemetryObserver, ConsoleLogEntry, NetworkLogEntry } from '../../../domain/interfaces/telemetry-observer.interface.js';
import { Issue, IssueType } from '../../../domain/entities/issue.entity.js';

export class PlaywrightTelemetryObserver implements ITelemetryObserver {
  private readonly issues: Issue[] = [];
  private readonly consoleLogs: ConsoleLogEntry[] = [];
  private readonly networkLogs: NetworkLogEntry[] = [];
  private static readonly MAX_LOGS = 200;
  private attachedPage: Page | null = null;

  private readonly onConsole = (msg: ConsoleMessage) => {
    const type = msg.type();
    const text = msg.text();
    const loc = msg.location();
    const locStr = loc ? `${loc.url}:${loc.lineNumber}:${loc.columnNumber}` : undefined;

    this.consoleLogs.push({
      type,
      text,
      timestamp: new Date().toISOString(),
      location: locStr,
    });
    if (this.consoleLogs.length > PlaywrightTelemetryObserver.MAX_LOGS) {
      this.consoleLogs.shift();
    }

    if (type === 'error' || type === 'warning') {
      const isSecurity = text.includes('Content Security Policy') || text.includes('CORS') || text.includes('blocked by CORS') || text.includes('Refused to connect');
      const issueType: IssueType = isSecurity ? 'SECURITY_WARNING' : type === 'error' ? 'CONSOLE_ERROR' : 'WARNING';
      this.issues.push(
        Issue.create(issueType, `[Browser Console ${type.toUpperCase()}] ${text}`, this.attachedPage?.url() ?? '', {
          stack: locStr,
        })
      );
    }
  };

  private readonly onPageError = (err: Error) => {
    this.issues.push(
      Issue.create('PAGE_CRASH', `[Uncaught Exception] ${err.message}`, this.attachedPage?.url() ?? '', {
        stack: err.stack,
      })
    );
  };

  private readonly onResponse = async (res: Response) => {
    const status = res.status();
    const resourceType = res.request().resourceType();
    const url = res.url();
    const lowerUrl = url.toLowerCase();

    // Record network history
    try {
      const timing = res.request().timing();
      const duration = timing?.responseEnd && timing.responseEnd > 0 ? Math.round(timing.responseEnd) : undefined;
      this.networkLogs.push({
        method: res.request().method(),
        url,
        status,
        resourceType,
        timestamp: new Date().toISOString(),
        durationMs: duration,
      });
      if (this.networkLogs.length > PlaywrightTelemetryObserver.MAX_LOGS) {
        this.networkLogs.shift();
      }
    } catch {}

    // Check slow API performance (>2000ms)
    try {
      const timing = res.request().timing();
      if (timing && timing.responseEnd > 2000 && (resourceType === 'fetch' || resourceType === 'xhr' || resourceType === 'document')) {
        this.issues.push(
          Issue.create(
            'SLOW_NETWORK_WARNING',
            `[Slow Network Request ${Math.round(timing.responseEnd)}ms] ${res.request().method()} ${url}`,
            this.attachedPage?.url() ?? '',
            { details: { durationMs: Math.round(timing.responseEnd), status, url, resourceType } }
          )
        );
      }
    } catch {}

    // Feature #8: Filter telemetry noise — only capture meaningful failures.
    const isNoise =
      status < 400 ||
      (status === 404 && (lowerUrl.includes('favicon') || /\.(png|jpe?g|gif|webp|svg|css|woff2?|ttf|ico)(\?|$)/.test(lowerUrl))) ||
      lowerUrl.includes('analytics') ||
      lowerUrl.includes('gtag') ||
      lowerUrl.includes('facebook') ||
      lowerUrl.includes('doubleclick') ||
      lowerUrl.includes('googleadservices') ||
      (resourceType !== 'document' && resourceType !== 'xhr' && resourceType !== 'fetch' && status < 500);

    if (isNoise) return;

    // Deduplicate identical failures within the last 5 seconds
    const now = Date.now();
    const dup = this.issues.find(
      (i) => i.type === 'NETWORK_FAILURE' && i.details?.['url'] === url && now - new Date(i.timestamp).getTime() < 5000
    );
    if (dup) return;

    let bodyPreview: string | undefined;
    try {
      const text = await res.text();
      if (text) {
        try {
          const parsedJson = JSON.parse(text);
          bodyPreview = JSON.stringify(parsedJson, null, 2);
        } catch {
          bodyPreview = text.length > 500 ? text.substring(0, 500) + '... [truncated]' : text;
        }
      }
    } catch {
      // Body might be binary or already consumed
    }

    this.issues.push(
      Issue.create(
        'NETWORK_FAILURE',
        `[HTTP ${status} ${res.statusText() || 'Error'}] ${res.request().method()} ${url}`,
        this.attachedPage?.url() ?? '',
        {
          details: {
            status,
            statusText: res.statusText(),
            method: res.request().method(),
            url,
            resourceType,
            responseBody: bodyPreview,
          },
        }
      )
    );
  };

  private readonly onRequestFailed = (req: Request) => {
    const failure = req.failure();
    const errorText = failure?.errorText ?? 'Request failed';

    this.networkLogs.push({
      method: req.method(),
      url: req.url(),
      status: undefined,
      resourceType: req.resourceType(),
      timestamp: new Date().toISOString(),
    });
    if (this.networkLogs.length > PlaywrightTelemetryObserver.MAX_LOGS) {
      this.networkLogs.shift();
    }

    const isSecurity = errorText.includes('CORS') || errorText.includes('ERR_BLOCKED_BY_CSP') || errorText.includes('ERR_CERT');
    const issueType: IssueType = isSecurity ? 'SECURITY_WARNING' : 'NETWORK_FAILURE';
    this.issues.push(
      Issue.create(
        issueType,
        `[Fetch / Network Failed] ${req.method()} ${req.url()} (${errorText})`,
        this.attachedPage?.url() ?? '',
        {
          details: {
            failureText: errorText,
            method: req.method(),
            url: req.url(),
            resourceType: req.resourceType(),
          },
        }
      )
    );
  };

  private readonly onPageCrash = () => {
    this.issues.push(
      Issue.create('PAGE_CRASH', '[Fatal Browser Process Crash] The browser web page crashed or ran out of memory (OOM / Infinite Loop).', this.attachedPage?.url() ?? '')
    );
  };

  attach(page: unknown): void {
    this.detach();
    const pwPage = page as Page;
    this.attachedPage = pwPage;

    pwPage.on('console', this.onConsole);
    pwPage.on('pageerror', this.onPageError);
    pwPage.on('crash', this.onPageCrash);
    pwPage.on('response', this.onResponse);
    pwPage.on('requestfailed', this.onRequestFailed);
  }

  getIssues(): Issue[] {
    return [...this.issues];
  }

  getRecentIssues(sinceTimestamp?: string): Issue[] {
    if (!sinceTimestamp) return this.getIssues();
    const since = new Date(sinceTimestamp).getTime();
    return this.issues.filter((i) => new Date(i.timestamp).getTime() >= since);
  }

  getConsoleLogs(limit = 50): ConsoleLogEntry[] {
    return this.consoleLogs.slice(-limit);
  }

  getNetworkLogs(limit = 50): NetworkLogEntry[] {
    return this.networkLogs.slice(-limit);
  }

  clear(): void {
    this.issues.length = 0;
    this.consoleLogs.length = 0;
    this.networkLogs.length = 0;
  }

  detach(): void {
    if (this.attachedPage) {
      this.attachedPage.off('console', this.onConsole);
      this.attachedPage.off('pageerror', this.onPageError);
      this.attachedPage.off('crash', this.onPageCrash);
      this.attachedPage.off('response', this.onResponse);
      this.attachedPage.off('requestfailed', this.onRequestFailed);
      this.attachedPage = null;
    }
  }

  createIsolatedInstance(): ITelemetryObserver {
    return new PlaywrightTelemetryObserver();
  }
}
