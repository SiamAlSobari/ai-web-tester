import fs from 'node:fs/promises';
import path from 'node:path';
import { load as yamlLoad } from 'js-yaml';
import { SessionManager } from '../session-manager.js';
import { type AssertionKind, type ComparisonOperator } from '../assertion-engine.js';

export interface ScenarioStep {
  navigate?: string;
  click?: number | string;
  fill?: { ref: number | string; value: string | number };
  fill_form?: { formRef?: number | string; mode?: 'valid' | 'fuzz'; overrides?: Record<string, string> };
  hover?: number | string;
  press?: string;
  select?: { ref: number | string; value: string };
  scroll?: string | number;
  screenshot?: string;
  assert?: { ref?: number | string; kind: AssertionKind; expected?: string | number | boolean; operator?: ComparisonOperator; timeoutMs?: number };
  assertPerf?: { metric: 'fcp' | 'load' | 'ttfb' | 'domContentLoaded' | 'dcl'; thresholdMs: number; operator?: 'lte' | 'lt' | 'gte' | 'gt' | 'equals' };
  mock?: { urlPattern: string; status?: number; body?: string | Record<string, unknown>; contentType?: string };
  mockReset?: { urlPattern?: string };
  wait?: number;
  waitFor?: { ref?: number | string; state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeoutMs?: number };
  extract?: { varName: string; ref?: number | string; attribute?: 'text' | 'value' | 'html' | 'href' };
  request?: { method?: string; url: string; body?: string | Record<string, unknown>; headers?: Record<string, string>; expectStatus?: number };
  retry?: { attempts?: number };
  timeoutMs?: number;
}

export interface ScenarioConfig {
  name: string;
  baseUrl?: string;
  headless?: boolean;
  storageState?: string;
  device?: string;
  data?: Record<string, string | number>[];
  browser?: 'chromium' | 'firefox' | 'webkit';
  retries?: number;
  concurrency?: number;
  beforeAll?: ScenarioStep[];
  afterAll?: ScenarioStep[];
  beforeEach?: ScenarioStep[];
  afterEach?: ScenarioStep[];
  steps: ScenarioStep[];
}

export interface ScenarioRunResult {
  name: string;
  passed: boolean;
  stepsExecuted: number;
  failures: string[];
  reportPath?: string;
}

/**
 * Scenario YAML Runner — CI/CD replayable test flow with data-driven rows, hooks,
 * semantic selector resolution, and clean Hexagonal SessionManager delegation.
 */
export class ScenarioRunner {
  constructor(private readonly sessionManager: SessionManager) {}

  async runFromYaml(filePath: string): Promise<ScenarioRunResult> {
    const raw = await fs.readFile(filePath, 'utf-8');
    const config = yamlLoad(raw) as ScenarioConfig;
    return this.run(config);
  }

  async run(config: ScenarioConfig): Promise<ScenarioRunResult> {
    const failures: string[] = [];
    const dataRows = config.data && config.data.length > 0 ? config.data : [undefined];
    let stepsExecuted = 0;
    let lastReportPath: string | undefined;
    const retries = config.retries ?? 0;
    const concurrency = Math.min(config.concurrency ?? 1, 4);

    const runRow = async (row: Record<string, string | number> | undefined, rowIdx: number) => {
      let lastErr: string | null = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        const sessionId = `scenario-${Date.now()}-${rowIdx}-${attempt}-${Math.random().toString(36).substring(2, 6)}`;
        const vars: Record<string, string> = row ? Object.fromEntries(Object.entries(row).map(([k, v]) => [k, String(v)])) : {};
        try {
          await this.sessionManager.startSession({
            url: config.baseUrl ?? 'about:blank',
            headless: config.headless ?? true,
            device: config.device,
            browser: config.browser,
            storageState: config.storageState,
            sessionId,
          });
          if (config.beforeAll) {
            for (const s of config.beforeAll) {
              stepsExecuted++;
              await this.runStep(s, vars, sessionId);
            }
          }
          if (config.beforeEach) {
            for (const s of config.beforeEach) {
              stepsExecuted++;
              await this.runStep(s, vars, sessionId);
            }
          }
          for (const step of config.steps) {
            stepsExecuted++;
            await this.runStep(step, vars, sessionId);
          }
          if (config.afterEach) {
            for (const s of config.afterEach) {
              stepsExecuted++;
              await this.runStep(s, vars, sessionId);
            }
          }
          if (config.afterAll) {
            for (const s of config.afterAll) {
              stepsExecuted++;
              await this.runStep(s, vars, sessionId);
            }
          }
          const report = await this.sessionManager.generateReport(
            {
              title: config.name,
              outputPath: path.resolve(
                process.cwd(),
                'test-reports',
                `${this.safeName(config.name)}${dataRows.length > 1 ? `-row${rowIdx}` : ''}.md`
              ),
            },
            sessionId
          );
          lastReportPath = report.filepath;
          if (report.report.status === 'FAILED') {
            throw new Error(`${config.name}: report status FAILED (${report.report.issues.length} issues)`);
          }
          return;
        } catch (err: unknown) {
          lastErr = err instanceof Error ? err.message : String(err);
          if (attempt === retries) failures.push(lastErr);
          else await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        } finally {
          await this.sessionManager.closeSession(sessionId).catch(() => {});
        }
        if (lastErr && attempt === retries) break;
        if (!lastErr) break;
      }
    };

    if (concurrency > 1 && dataRows.length > 1) {
      for (let i = 0; i < dataRows.length; i += concurrency) {
        const batch = dataRows.slice(i, i + concurrency).map((row, bi) => runRow(row, i + bi));
        await Promise.all(batch);
      }
    } else {
      for (let idx = 0; idx < dataRows.length; idx++) {
        await runRow(dataRows[idx], idx);
      }
    }

    return {
      name: config.name,
      passed: failures.length === 0,
      stepsExecuted,
      failures,
      reportPath: lastReportPath,
    };
  }

  private async runStep(step: ScenarioStep, vars: Record<string, string> | undefined, sessionId: string): Promise<void> {
    if (step.navigate) {
      await this.sessionManager.executeAction({ type: 'navigate', value: this.interpolate(step.navigate, vars) }, sessionId);
      return;
    }
    if (step.fill_form) {
      const formRef =
        step.fill_form.formRef !== undefined
          ? await this.resolveTarget(step.fill_form.formRef, vars, sessionId)
          : undefined;
      const overrides = step.fill_form.overrides
        ? Object.fromEntries(
            Object.entries(step.fill_form.overrides).map(([k, v]) => [k, this.interpolate(String(v), vars)])
          )
        : undefined;
      await this.sessionManager.executeAction(
        {
          type: 'fill_form',
          ref: formRef,
          value: step.fill_form.mode ?? 'valid',
          overrides,
        },
        sessionId
      );
      return;
    }
    if (step.mock) {
      await this.sessionManager.routeMock(
        {
          urlPattern: this.interpolate(step.mock.urlPattern, vars),
          status: step.mock.status,
          body: step.mock.body,
          contentType: step.mock.contentType,
        },
        sessionId
      );
      return;
    }
    if (step.mockReset) {
      await this.sessionManager.routeUnmock(
        step.mockReset.urlPattern ? this.interpolate(step.mockReset.urlPattern, vars) : undefined,
        sessionId
      );
      return;
    }
    if (step.click !== undefined) {
      const ref = await this.resolveTarget(step.click, vars, sessionId);
      await this.sessionManager.executeAction({ type: 'click', ref }, sessionId);
      return;
    }
    if (step.fill) {
      const ref = await this.resolveTarget(step.fill.ref, vars, sessionId);
      await this.sessionManager.executeAction(
        { type: 'fill', ref, value: this.interpolate(String(step.fill.value), vars) },
        sessionId
      );
      return;
    }
    if (step.hover !== undefined) {
      const ref = await this.resolveTarget(step.hover, vars, sessionId);
      await this.sessionManager.executeAction({ type: 'hover', ref }, sessionId);
      return;
    }
    if (step.press) {
      await this.sessionManager.executeAction({ type: 'press', value: this.interpolate(step.press, vars) }, sessionId);
      return;
    }
    if (step.select) {
      const ref = await this.resolveTarget(step.select.ref, vars, sessionId);
      await this.sessionManager.executeAction(
        { type: 'select', ref, value: this.interpolate(step.select.value, vars) },
        sessionId
      );
      return;
    }
    if (step.scroll !== undefined) {
      await this.sessionManager.executeAction(
        {
          type: 'scroll',
          value: typeof step.scroll === 'number' ? String(step.scroll) : this.interpolate(String(step.scroll), vars),
        },
        sessionId
      );
      return;
    }
    if (step.screenshot) {
      await this.sessionManager.takeScreenshot(this.interpolate(step.screenshot, vars), false, sessionId);
      return;
    }
    if (step.assert) {
      const ref =
        step.assert.ref !== undefined ? await this.resolveTarget(step.assert.ref, vars, sessionId) : undefined;
      const expected = typeof step.assert.expected === 'string' ? this.interpolate(step.assert.expected, vars) : step.assert.expected;
      const res = await this.sessionManager.assert({
        ref,
        kind: step.assert.kind,
        expected,
        operator: step.assert.operator,
        timeoutMs: step.assert.timeoutMs,
        sessionId,
      });
      if (!res.result.passed) throw new Error(`Assertion failed: ${res.result.message}`);
      return;
    }
    if (step.assertPerf) {
      const res = await this.sessionManager.assertPerformance(
        step.assertPerf.metric,
        step.assertPerf.thresholdMs,
        step.assertPerf.operator,
        sessionId
      );
      if (!res.result.passed) throw new Error(`Perf assertion failed: ${res.result.message}`);
      return;
    }
    if (step.waitFor) {
      const ref =
        step.waitFor.ref !== undefined ? await this.resolveTarget(step.waitFor.ref, vars, sessionId) : undefined;
      if (ref !== undefined) {
        await this.sessionManager.waitForSelector(ref, step.waitFor.state ?? 'visible', step.waitFor.timeoutMs ?? 10000, sessionId);
      } else {
        await new Promise((r) => setTimeout(r, step.waitFor!.timeoutMs ?? 1000));
      }
      return;
    }
    if (step.extract) {
      const ref =
        step.extract.ref !== undefined ? await this.resolveTarget(step.extract.ref, vars, sessionId) : undefined;
      if (ref !== undefined) {
        const val = await this.sessionManager.extractValue(ref, step.extract.attribute ?? 'text', sessionId);
        if (vars) vars[step.extract.varName] = val;
      }
      return;
    }
    if (step.request) {
      const url = this.interpolate(step.request.url, vars);
      const body = typeof step.request.body === 'string' ? this.interpolate(step.request.body, vars) : step.request.body;
      const res = await this.sessionManager.apiRequest(
        {
          method: step.request.method ?? 'GET',
          url,
          body,
          headers: step.request.headers,
        },
        sessionId
      );
      if (step.request.expectStatus !== undefined && res.status !== step.request.expectStatus) {
        throw new Error(`Request ${url} expected ${step.request.expectStatus} got ${res.status}: ${res.body.slice(0, 300)}`);
      }
      return;
    }
    if (step.wait !== undefined) {
      await new Promise((r) => setTimeout(r, step.wait));
      return;
    }
  }

  private async resolveTarget(refOrSelector: number | string, vars: Record<string, string> | undefined, sessionId: string): Promise<number> {
    if (typeof refOrSelector === 'number') return refOrSelector;
    const interpolated = this.interpolate(String(refOrSelector), vars);
    return this.sessionManager.resolveTargetRef(interpolated, sessionId);
  }

  private interpolate(value: string, vars?: Record<string, string>): string {
    let out = value
      .replace(/\$\{\{\s*env\.(\w+)\s*\}\}/g, (_, key) => process.env[key] ?? '')
      .replace(/\{\{\s*env\.(\w+)\s*\}\}/g, (_, key) => process.env[key] ?? '');

    if (vars) {
      out = out.replace(/\{\{(\w+)\}\}/g, (_, key) => vars[key] ?? `{{${key}}}`);
    }

    return this.interpolateFaker(out);
  }

  private interpolateFaker(value: string): string {
    return value.replace(/\{\{faker\.(\w+)(?::([^}]+))?\}\}/g, (_, kind: string, arg: string | undefined) => {
      switch (kind) {
        case 'email':
          return `test+${Math.random().toString(36).slice(2, 8)}@example.com`;
        case 'uuid':
          return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        case 'int': {
          const m = arg?.match(/(\d+)-(\d+)/);
          const lo = m ? parseInt(m[1]!, 10) : 0;
          const hi = m ? parseInt(m[2]!, 10) : 100;
          return String(Math.floor(Math.random() * (hi - lo + 1)) + lo);
        }
        case 'name':
          return `User${Math.random().toString(36).slice(2, 6)}`;
        default:
          return `{{faker.${kind}}}`;
      }
    });
  }

  private safeName(name: string): string {
    return name.replace(/[^a-z0-9-_]/gi, '_').toLowerCase();
  }
}
