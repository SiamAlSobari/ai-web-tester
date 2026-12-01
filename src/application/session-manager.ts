import path from 'node:path';
import fs from 'node:fs/promises';
import { IBrowserDriver, LaunchOptions, MockRouteOptions } from '../domain/interfaces/browser-driver.interface.js';
import { ITelemetryObserver, ConsoleLogEntry, NetworkLogEntry } from '../domain/interfaces/telemetry-observer.interface.js';
import { IReporter } from '../domain/interfaces/reporter.interface.js';
import { Session } from '../domain/entities/session.entity.js';
import { PageState } from '../domain/entities/page-state.entity.js';
import { Issue } from '../domain/entities/issue.entity.js';
import { TestReport } from '../domain/entities/test-report.entity.js';
import { A11yAuditResult } from '../domain/entities/a11y.entity.js';
import { StateExtractor } from './state-extractor.js';
import { ActionExecutor, ExecuteActionParams, ExecuteActionResult } from './action-executor.js';
import { ReportBuilder, BuildReportOptions, BuildReportResult } from './report-builder.js';
import { AssertionEngine, AssertionParams, AssertionResult, PerfMetric } from './assertion-engine.js';
import { ElementNotFoundError, SessionNotInitializedError } from '../shared/errors/domain-errors.js';
import { assertUrlAllowed, type SecurityConfig } from '../shared/config/security.js';
import { publishLiveEvent } from '../shared/events/live-bus.js';

export interface StartSessionOptions extends LaunchOptions {
  url: string;
  sessionId?: string;
}

export interface AssertParams extends AssertionParams {
  sessionId?: string;
}

export interface SessionSummary {
  id: string;
  url: string;
  status: string;
  actions: number;
  issues: number;
}

export interface SessionManagerOptions {
  driverFactory?: () => IBrowserDriver;
  telemetryFactory?: () => ITelemetryObserver;
}

export class SessionManager {
  private readonly sessions: Map<string, Session> = new Map();
  private readonly sessionDrivers: Map<string, IBrowserDriver> = new Map();
  private readonly sessionTelemetries: Map<string, ITelemetryObserver> = new Map();
  private readonly stateExtractors: Map<string, StateExtractor> = new Map();
  private readonly actionExecutors: Map<string, ActionExecutor> = new Map();
  private readonly assertionEngines: Map<string, AssertionEngine> = new Map();
  private primarySessionId: string | null = null;
  private activeSessionId: string | null = null;
  private securityConfig?: SecurityConfig;

  constructor(
    private readonly driver: IBrowserDriver,
    private readonly telemetry: ITelemetryObserver,
    private readonly reporter: IReporter,
    private readonly options?: SessionManagerOptions
  ) {}

  setSecurityConfig(config?: SecurityConfig): void {
    this.securityConfig = config;
  }

  getSecurityConfig(): SecurityConfig | undefined {
    return this.securityConfig;
  }

  private createSessionDriver(): IBrowserDriver {
    if (this.options?.driverFactory) return this.options.driverFactory();
    if (this.driver.createIsolatedInstance) return this.driver.createIsolatedInstance();
    try {
      const Ctor = (this.driver as { constructor?: unknown }).constructor;
      if (typeof Ctor === 'function' && Ctor !== Object) {
        const instance = new (Ctor as new () => IBrowserDriver)();
        if (instance && typeof instance.launch === 'function') return instance;
      }
    } catch {
      // Fallback for custom object literal mocks
    }
    return this.driver;
  }

  private createSessionTelemetry(): ITelemetryObserver {
    if (this.options?.telemetryFactory) return this.options.telemetryFactory();
    if (this.telemetry.createIsolatedInstance) return this.telemetry.createIsolatedInstance();
    try {
      const Ctor = (this.telemetry as { constructor?: unknown }).constructor;
      if (typeof Ctor === 'function' && Ctor !== Object) {
        const instance = new (Ctor as new () => ITelemetryObserver)();
        if (instance && typeof instance.attach === 'function') return instance;
      }
    } catch {
      // Fallback for custom object literal mocks
    }
    return this.telemetry;
  }

  async startSession(options: StartSessionOptions): Promise<{ sessionId: string; session: Session; state: PageState }> {
    assertUrlAllowed(options.url, this.securityConfig);

    const session = Session.create(options.url);
    const sessionId = options.sessionId || session.id;

    if (this.sessions.has(sessionId)) {
      await this.closeSession(sessionId).catch(() => {});
    }

    const usePrimary = this.primarySessionId === null;
    const sessionDriver = usePrimary ? this.driver : this.createSessionDriver();
    const sessionTelemetry = usePrimary ? this.telemetry : this.createSessionTelemetry();
    if (usePrimary) {
      this.primarySessionId = sessionId;
    }

    sessionTelemetry.clear();
    this.sessions.set(sessionId, session);
    this.sessionDrivers.set(sessionId, sessionDriver);
    this.sessionTelemetries.set(sessionId, sessionTelemetry);
    this.activeSessionId = sessionId;

    try {
      await sessionDriver.launch(options);
      sessionDriver.attachTelemetry?.(sessionTelemetry);

      publishLiveEvent('session:start', { sessionId, url: options.url });

      const viewport = sessionDriver.getViewport?.() ?? undefined;
      const stateExtractor = new StateExtractor(sessionDriver, sessionTelemetry, viewport);
      const assertionEngine = new AssertionEngine(sessionDriver, stateExtractor);
      const actionExecutor = new ActionExecutor(sessionDriver, sessionTelemetry, stateExtractor, assertionEngine);

      this.stateExtractors.set(sessionId, stateExtractor);
      this.assertionEngines.set(sessionId, assertionEngine);
      this.actionExecutors.set(sessionId, actionExecutor);

      await sessionDriver.navigate(options.url);
      const initialState = await stateExtractor.extractCurrentState();
      session.updateState(initialState);

      return { sessionId, session, state: initialState };
    } catch (err) {
      this.sessions.delete(sessionId);
      this.sessionDrivers.delete(sessionId);
      this.sessionTelemetries.delete(sessionId);
      this.stateExtractors.delete(sessionId);
      this.assertionEngines.delete(sessionId);
      this.actionExecutors.delete(sessionId);
      if (this.primarySessionId === sessionId) {
        this.primarySessionId = null;
      }
      if (this.activeSessionId === sessionId) {
        const remaining = Array.from(this.sessions.keys());
        this.activeSessionId = remaining.length > 0 ? remaining[remaining.length - 1]! : null;
      }
      sessionTelemetry.detach();
      await sessionDriver.close().catch(() => {});
      throw err;
    }
  }

  private resolveSessionId(sessionId?: string): string {
    const id = sessionId || this.activeSessionId;
    if (!id) throw new SessionNotInitializedError();
    return id;
  }

  private getSession(sessionId?: string): Session {
    const id = this.resolveSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session || session.status === 'CLOSED') throw new SessionNotInitializedError();
    return session;
  }

  private getDriverForSession(sessionId?: string): IBrowserDriver {
    const id = this.resolveSessionId(sessionId);
    return this.sessionDrivers.get(id) ?? this.driver;
  }

  private getTelemetryForSession(sessionId?: string): ITelemetryObserver {
    const id = this.resolveSessionId(sessionId);
    return this.sessionTelemetries.get(id) ?? this.telemetry;
  }

  private getExecutor(sessionId?: string): ActionExecutor {
    const id = this.resolveSessionId(sessionId);
    const ex = this.actionExecutors.get(id);
    if (!ex) throw new SessionNotInitializedError();
    return ex;
  }

  private getAssertionEngine(sessionId?: string): AssertionEngine {
    const id = this.resolveSessionId(sessionId);
    return this.assertionEngines.get(id) ?? new AssertionEngine(this.getDriverForSession(id));
  }

  async executeAction(params: ExecuteActionParams, sessionId?: string): Promise<ExecuteActionResult> {
    const sid = this.resolveSessionId(sessionId);
    if (params.type === 'navigate' && params.value) {
      assertUrlAllowed(params.value, this.securityConfig);
    }
    const session = this.getSession(sid);
    const result = await this.getExecutor(sid).execute(session, params);
    publishLiveEvent('action:executed', { sessionId: sid, action: result.action.toJSON() });
    return result;
  }

  enforceAllowed(url: string): void {
    assertUrlAllowed(url, this.securityConfig);
  }

  async resolveTargetRef(refOrSelector: number | string, sessionId?: string): Promise<number> {
    if (typeof refOrSelector === 'number') return refOrSelector;
    const trimmed = refOrSelector.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);

    const sid = this.resolveSessionId(sessionId);
    const drv = this.getDriverForSession(sid);
    const resolved = await drv.resolveSelectorRef?.(trimmed);
    if (resolved !== undefined) return resolved;
    throw new ElementNotFoundError(trimmed);
  }

  async assert(params: AssertParams): Promise<{ sessionId: string; result: AssertionResult }> {
    const sid = this.resolveSessionId(params.sessionId);
    const session = this.getSession(sid);
    const engine = this.getAssertionEngine(sid);
    const result = await engine.assert(session, params);
    if (!result.passed) {
      session.recordIssue(engine.createIssueForFailure(session, params.kind, result));
    }
    publishLiveEvent('assertion:result', { sessionId: sid, passed: result.passed, message: result.message });
    return { sessionId: sid, result };
  }

  async assertPerformance(
    metric: PerfMetric,
    thresholdMs: number,
    operator: 'lte' | 'lt' | 'gte' | 'gt' | 'equals' = 'lte',
    sessionId?: string
  ) {
    const sid = this.resolveSessionId(sessionId);
    const session = this.getSession(sid);
    const engine = this.getAssertionEngine(sid);
    const result = await engine.assertPerformance(session, metric, thresholdMs, operator);
    if (!result.passed) {
      session.recordIssue(
        Issue.create('ASSERTION_FAILURE', `[Perf Budget] ${result.message}`, session.targetUrl, {
          details: { metric, thresholdMs, actualMs: result.actualMs },
        })
      );
    }
    return { sessionId: sid, result };
  }

  async inspect(sessionId?: string): Promise<{ sessionId: string; session: Session; state: PageState; llmContext: string }> {
    const sid = this.resolveSessionId(sessionId);
    const session = this.getSession(sid);
    const stateExtractor = this.stateExtractors.get(sid)!;
    const state = await stateExtractor.extractCurrentState();
    session.updateState(state);
    return { sessionId: sid, session, state, llmContext: state.toLLMContext() };
  }

  async saveAuthState(customPath?: string, sessionId?: string): Promise<{ filepath: string }> {
    const sid = this.resolveSessionId(sessionId);
    this.getSession(sid);
    const drv = this.getDriverForSession(sid);
    const artifactDir = path.resolve(process.cwd(), 'artifacts', 'auth');
    await fs.mkdir(artifactDir, { recursive: true });
    const targetFile = customPath || path.join(artifactDir, `auth-${Date.now()}.json`);
    const savedPath = await drv.saveStorageState(targetFile);
    return { filepath: savedPath };
  }

  getTabs(sessionId?: string): Array<{ index: number; url: string; title: string; isActive: boolean }> {
    if (sessionId || this.activeSessionId) {
      try {
        return this.getDriverForSession(sessionId).getPages();
      } catch {
        return this.driver.getPages();
      }
    }
    return this.driver.getPages();
  }

  async switchTab(tabIndex: number, sessionId?: string): Promise<{ sessionId: string; session: Session; state: PageState; llmContext: string }> {
    const sid = this.resolveSessionId(sessionId);
    const session = this.getSession(sid);
    const drv = this.getDriverForSession(sid);
    const tel = this.getTelemetryForSession(sid);
    await drv.switchPage(tabIndex);
    drv.attachTelemetry?.(tel);
    const stateExtractor = this.stateExtractors.get(sid)!;
    const state = await stateExtractor.extractCurrentState();
    session.updateState(state);
    return { sessionId: sid, session, state, llmContext: state.toLLMContext() };
  }

  async saveTrace(customPath?: string, sessionId?: string): Promise<{ filepath: string }> {
    const sid = this.resolveSessionId(sessionId);
    this.getSession(sid);
    const drv = this.getDriverForSession(sid);
    const traceDir = path.resolve(process.cwd(), 'artifacts', 'traces');
    await fs.mkdir(traceDir, { recursive: true });
    const targetFile = customPath || path.join(traceDir, `trace-${Date.now()}.zip`);
    if (drv.isTracingActive?.()) {
      await drv.saveTrace?.(targetFile);
    }
    return { filepath: targetFile };
  }

  async takeScreenshot(name?: string, fullPage = false, sessionId?: string): Promise<{ filepath: string }> {
    const sid = this.resolveSessionId(sessionId);
    const session = this.getSession(sid);
    const drv = this.getDriverForSession(sid);
    const artifactName = name ? (name.endsWith('.png') ? name : `${name}.png`) : `screenshot-${Date.now()}.png`;
    const artifactDir = path.resolve(process.cwd(), 'artifacts');
    await fs.mkdir(artifactDir, { recursive: true });
    const filepath = path.join(artifactDir, artifactName);
    await drv.captureScreenshot(filepath, fullPage);
    session.recordScreenshot(filepath);
    return { filepath };
  }

  async fillForm(
    options?: { formRef?: number; mode?: 'valid' | 'fuzz'; overrides?: Record<string, string> },
    sessionId?: string
  ): Promise<{ result: { filledFields: Record<string, string>; message: string }; state: PageState; llmContext: string }> {
    const sid = this.resolveSessionId(sessionId);
    const session = this.getSession(sid);
    const drv = this.getDriverForSession(sid);
    const fillResult = (await drv.fillForm?.(options)) ?? { filledFields: {}, message: 'fillForm not supported' };
    const stateExtractor = this.stateExtractors.get(sid)!;
    const state = await stateExtractor.extractCurrentState();
    session.updateState(state);
    return { result: fillResult, state, llmContext: `${fillResult.message}\n\n${state.toLLMContext()}` };
  }

  async generateScenario(name = 'Generated Scenario', sessionId?: string): Promise<{ yaml: string; filepath?: string }> {
    const session = this.getSession(sessionId);
    const steps: Array<Record<string, unknown>> = [];

    for (const a of session.actions) {
      if (a.type === 'navigate' && a.value) steps.push({ navigate: a.value });
      else if (a.type === 'click' && a.targetRef !== undefined) steps.push({ click: a.targetRef });
      else if (a.type === 'fill' && a.targetRef !== undefined) steps.push({ fill: { ref: a.targetRef, value: a.value ?? '' } });
      else if (a.type === 'select' && a.targetRef !== undefined) steps.push({ select: { ref: a.targetRef, value: a.value ?? '' } });
      else if (a.type === 'hover' && a.targetRef !== undefined) steps.push({ hover: a.targetRef });
      else if (a.type === 'press' && a.value) steps.push({ press: a.value });
      else if (a.type === 'scroll') steps.push({ scroll: a.value || 'down' });
      else if (a.type === 'screenshot') steps.push({ screenshot: `step-${a.stepNumber}` });
    }

    const scenarioObj = {
      name,
      baseUrl: session.targetUrl,
      headless: true,
      steps,
    };

    const yamlModule = await import('js-yaml');
    const yamlStr = yamlModule.dump(scenarioObj);
    const targetDir = path.resolve(process.cwd(), 'scenarios');
    await fs.mkdir(targetDir, { recursive: true });
    const targetFile = path.join(targetDir, `${name.toLowerCase().replace(/[^a-z0-9]/g, '_')}.yaml`);
    await fs.writeFile(targetFile, yamlStr, 'utf-8');
    return { yaml: yamlStr, filepath: targetFile };
  }

  buildReportObject(options?: { title?: string }, sessionId?: string): TestReport {
    const session = this.getSession(sessionId);
    const title = options?.title || `Test Run for ${session.targetUrl}`;
    return TestReport.fromSession(
      title,
      session.actions,
      session.issues,
      session.screenshotPaths,
      session.targetUrl,
      session.startedAt,
      session.currentState?.performance
    );
  }

  async generateReport(options?: BuildReportOptions, sessionId?: string): Promise<BuildReportResult> {
    const session = this.getSession(sessionId);
    const reportBuilder = new ReportBuilder(this.reporter);
    return reportBuilder.buildFromSession(session, options);
  }

  async generateReportWith(customReporter: IReporter, options?: BuildReportOptions, sessionId?: string): Promise<BuildReportResult> {
    const session = this.getSession(sessionId);
    const reportBuilder = new ReportBuilder(customReporter);
    return reportBuilder.buildFromSession(session, options);
  }

  listSessions(): SessionSummary[] {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      url: s.targetUrl,
      status: s.status,
      actions: s.actions.length,
      issues: s.issues.length,
    }));
  }

  async closeSession(sessionId?: string): Promise<void> {
    const id = sessionId || this.activeSessionId;
    if (!id) return;
    publishLiveEvent('session:close', { sessionId: id });
    const session = this.sessions.get(id);
    const drv = this.sessionDrivers.get(id);
    const tel = this.sessionTelemetries.get(id);

    if (session) {
      session.close();
      this.sessions.delete(id);
      this.sessionDrivers.delete(id);
      this.sessionTelemetries.delete(id);
      this.stateExtractors.delete(id);
      this.actionExecutors.delete(id);
      this.assertionEngines.delete(id);
    }

    if (this.primarySessionId === id) {
      this.primarySessionId = null;
    }

    if (this.activeSessionId === id) {
      const remaining = Array.from(this.sessions.keys());
      this.activeSessionId = remaining.length > 0 ? remaining[remaining.length - 1]! : null;
    }

    const driverStillShared = drv ? Array.from(this.sessionDrivers.values()).includes(drv) : false;
    const telemetryStillShared = tel ? Array.from(this.sessionTelemetries.values()).includes(tel) : false;

    if (tel && !telemetryStillShared) {
      tel.detach();
    }
    if (drv && !driverStillShared) {
      await drv.close().catch(() => {});
    } else if (!drv && this.sessions.size === 0) {
      this.telemetry.detach();
      await this.driver.close().catch(() => {});
    }
  }

  async closeAll(): Promise<void> {
    for (const id of Array.from(this.sessions.keys())) {
      await this.closeSession(id);
    }
  }

  getActiveSession(sessionId?: string): Session | null {
    try {
      return this.getSession(sessionId);
    } catch {
      return null;
    }
  }

  getDriver(sessionId?: string): IBrowserDriver {
    const id = sessionId || this.activeSessionId;
    if (id && this.sessionDrivers.has(id)) {
      return this.sessionDrivers.get(id)!;
    }
    return this.driver;
  }

  getTelemetry(sessionId?: string): ITelemetryObserver {
    const id = sessionId || this.activeSessionId;
    if (id && this.sessionTelemetries.has(id)) {
      return this.sessionTelemetries.get(id)!;
    }
    return this.telemetry;
  }

  async compareScreenshot(
    currentPath: string,
    baselinePath: string,
    threshold?: number,
    sessionId?: string
  ): Promise<{ hasDiff: boolean; diffPercentage: number; message: string }> {
    const drv = sessionId || this.activeSessionId ? this.getDriverForSession(sessionId) : this.driver;
    if (drv.compareScreenshot) {
      return drv.compareScreenshot(currentPath, baselinePath, threshold);
    }
    return { hasDiff: false, diffPercentage: 0, message: 'Driver does not support screenshot comparison.' };
  }

  async routeMock(options: MockRouteOptions, sessionId?: string): Promise<void> {
    const sid = this.resolveSessionId(sessionId);
    this.getSession(sid);
    await this.getDriverForSession(sid).routeMock?.(options);
  }

  async routeUnmock(urlPattern?: string, sessionId?: string): Promise<void> {
    const sid = this.resolveSessionId(sessionId);
    this.getSession(sid);
    await this.getDriverForSession(sid).routeUnmock?.(urlPattern);
  }

  async auditA11y(sessionId?: string): Promise<A11yAuditResult> {
    const sid = this.resolveSessionId(sessionId);
    this.getSession(sid);
    const drv = this.getDriverForSession(sid);
    if (!drv.auditA11y) {
      throw new Error('Accessibility audit is not supported by driver.');
    }
    return drv.auditA11y();
  }

  async healthCheck(sessionId?: string): Promise<unknown> {
    const drv = sessionId || this.activeSessionId ? this.getDriverForSession(sessionId) : this.driver;
    return (await drv.healthCheck?.()) ?? { alive: drv.isAlive() };
  }

  async waitForSelector(
    ref: number,
    state?: 'visible' | 'hidden' | 'attached' | 'detached',
    timeoutMs?: number,
    sessionId?: string
  ): Promise<void> {
    const sid = this.resolveSessionId(sessionId);
    this.getSession(sid);
    await this.getDriverForSession(sid).waitForSelector?.(ref, state ?? 'visible', timeoutMs);
  }

  async extractValue(ref: number, attribute?: 'text' | 'value' | 'html' | 'href', sessionId?: string): Promise<string> {
    const sid = this.resolveSessionId(sessionId);
    this.getSession(sid);
    return (await this.getDriverForSession(sid).extractValue?.(ref, attribute ?? 'text')) ?? '';
  }

  async apiRequest(
    options: { method: string; url: string; body?: string | Record<string, unknown>; headers?: Record<string, string> },
    sessionId?: string
  ): Promise<{ status: number; body: string }> {
    assertUrlAllowed(options.url, this.securityConfig);
    const sid = this.resolveSessionId(sessionId);
    this.getSession(sid);
    const drv = this.getDriverForSession(sid);
    if (!drv.apiRequest) {
      throw new Error('API request is not supported by driver.');
    }
    return drv.apiRequest(options);
  }

  async captureScreenshotBase64(fullPage?: boolean, sessionId?: string): Promise<string> {
    const sid = this.resolveSessionId(sessionId);
    this.getSession(sid);
    return (await this.getDriverForSession(sid).captureScreenshotBase64?.(fullPage)) ?? '';
  }

  getConsoleLogs(limit = 50, sessionId?: string): ConsoleLogEntry[] {
    const tel = sessionId || this.activeSessionId ? this.getTelemetryForSession(sessionId) : this.telemetry;
    return tel.getConsoleLogs?.(limit) ?? [];
  }

  getNetworkLogs(limit = 50, sessionId?: string): NetworkLogEntry[] {
    const tel = sessionId || this.activeSessionId ? this.getTelemetryForSession(sessionId) : this.telemetry;
    return tel.getNetworkLogs?.(limit) ?? [];
  }
}
