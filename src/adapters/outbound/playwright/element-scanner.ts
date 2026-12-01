import type { Frame, Locator, Page } from 'playwright';
import type { InteractiveScanResult, ScrollInfo } from '../../../domain/interfaces/browser-driver.interface.js';
import { ElementRef } from '../../../domain/value-objects/element-ref.vo.js';

interface ScannedRawElement {
  ref: number;
  tag: string;
  role: string;
  name: string;
  type?: string;
  placeholder?: string;
  value?: string;
  disabled: boolean;
  required: boolean;
  checked?: boolean;
  inViewport: boolean;
  options?: string[];
  testId?: string;
  id?: string;
  nameAttr?: string;
  tooltip?: string;
}

const INTERACTIVE_SELECTOR = [
  'button',
  'input',
  'textarea',
  'select',
  'a[href]',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[contenteditable="true"]',
  '[onclick]',
  '[data-testid]',
].join(', ');

/**
 * Scans main frame and child frames (including open Shadow DOM trees) in a single
 * evaluate pass per frame to avoid O(N) serial IPC round-trips.
 */
export async function scanPageInteractiveElements(
  page: Page,
  locatorCache: Map<number, Locator>,
  elementRefCache: Map<number, ElementRef>
): Promise<InteractiveScanResult> {
  locatorCache.clear();
  elementRefCache.clear();

  const url = page.url();
  const title = await page.title();

  let nextRefId = 1;
  const frames: Array<{ frame: Frame; maxItems: number }> = [{ frame: page.mainFrame(), maxItems: 500 }];
  for (const frame of page.frames()) {
    if (frame !== page.mainFrame()) {
      frames.push({ frame, maxItems: 20 });
    }
  }

  for (const { frame, maxItems } of frames) {
    try {
      const items = await frame.evaluate(
        ({ selector, startRef, limit }: { selector: string; startRef: number; limit: number }): ScannedRawElement[] => {
          const collected: Element[] = [];
          const seen = new Set<Element>();

          const collectFromRoot = (root: Document | ShadowRoot) => {
            // Clear stale data-ai-ref attributes from previous scans in this root
            const stale = Array.from(root.querySelectorAll('[data-ai-ref]'));
            for (const s of stale) {
              s.removeAttribute('data-ai-ref');
            }

            const matched = Array.from(root.querySelectorAll(selector));
            for (const el of matched) {
              if (!seen.has(el)) {
                seen.add(el);
                collected.push(el);
              }
            }

            // Recurse into open shadow roots in DOM order
            const allNodes = Array.from(root.querySelectorAll('*'));
            for (const node of allNodes) {
              if ((node as HTMLElement).shadowRoot) {
                collectFromRoot((node as HTMLElement).shadowRoot!);
              }
            }
          };

          collectFromRoot(document);

          const isElementVisible = (el: Element): boolean => {
            const htmlEl = el as HTMLElement;
            const inputEl = el as HTMLInputElement;
            if (el.tagName.toLowerCase() === 'input' && inputEl.type?.toLowerCase() === 'hidden') {
              return false;
            }
            const style = window.getComputedStyle(htmlEl);
            if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
              return false;
            }
            if (parseFloat(style.opacity || '1') === 0) {
              return false;
            }
            const anyEl = el as unknown as { checkVisibility?: (opts?: Record<string, boolean>) => boolean };
            if (typeof anyEl.checkVisibility === 'function') {
              try {
                if (!anyEl.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
                  return false;
                }
              } catch {
                // fallback to rect checks below
              }
            }
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && el.getClientRects().length > 0;
          };

          const results: ScannedRawElement[] = [];
          let currentRef = startRef;
          const vHeight = window.innerHeight || document.documentElement.clientHeight || 720;

          for (const el of collected) {
            if (results.length >= limit) break;
            if (!isElementVisible(el)) continue;

            const htmlEl = el as HTMLElement;
            const inputEl = el as HTMLInputElement;
            const selectEl = el as HTMLSelectElement;
            const tag = el.tagName.toLowerCase();
            const role = el.getAttribute('role') || tag;

            const svgTitle =
              el.querySelector('svg title')?.textContent?.trim() ||
              el.querySelector('svg')?.getAttribute('aria-label') ||
              '';
            const tooltip =
              el.getAttribute('title') ||
              el.getAttribute('data-tooltip') ||
              el.getAttribute('aria-description') ||
              '';
            const labelText =
              (inputEl.labels && inputEl.labels.length > 0 ? inputEl.labels[0]?.innerText?.trim() : '') || '';

            const rawName =
              el.getAttribute('aria-label') ||
              labelText ||
              htmlEl.innerText?.trim() ||
              svgTitle ||
              tooltip ||
              el.getAttribute('placeholder') ||
              el.getAttribute('name') ||
              el.getAttribute('id') ||
              '';

            let options: string[] | undefined;
            if (tag === 'select' && selectEl.options) {
              options = Array.from(selectEl.options)
                .map((o) => (o.text || o.value).trim())
                .filter(Boolean);
            }

            const rect = el.getBoundingClientRect();
            const inViewport = rect.top < vHeight && rect.bottom > 0;

            el.setAttribute('data-ai-ref', String(currentRef));

            const isCheckboxOrRadio =
              tag === 'input' && (inputEl.type === 'checkbox' || inputEl.type === 'radio');

            results.push({
              ref: currentRef,
              tag,
              role,
              name: rawName.substring(0, 80),
              type: inputEl.type || undefined,
              placeholder: el.getAttribute('placeholder') || undefined,
              value:
                inputEl.value !== undefined && inputEl.type !== 'password'
                  ? inputEl.value.substring(0, 50)
                  : undefined,
              disabled: htmlEl.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true',
              required: htmlEl.hasAttribute('required') || el.getAttribute('aria-required') === 'true',
              checked: isCheckboxOrRadio ? inputEl.checked : undefined,
              inViewport,
              options,
              testId:
                el.getAttribute('data-testid') ||
                el.getAttribute('data-test') ||
                el.getAttribute('data-cy') ||
                undefined,
              id: el.id || undefined,
              nameAttr: el.getAttribute('name') || undefined,
              tooltip: tooltip || undefined,
            });

            currentRef++;
          }

          return results;
        },
        { selector: INTERACTIVE_SELECTOR, startRef: nextRefId, limit: maxItems }
      );

      for (const info of items) {
        const elementRef = new ElementRef({
          ref: info.ref,
          role: info.role,
          name: info.name,
          tag: info.tag,
          type: info.type,
          placeholder: info.placeholder,
          value: info.value,
          disabled: info.disabled,
          required: info.required,
          checked: info.checked,
          inViewport: info.inViewport,
          options: info.options,
          testId: info.testId,
          id: info.id,
          nameAttr: info.nameAttr,
          tooltip: info.tooltip,
        });
        locatorCache.set(info.ref, frame.locator(`[data-ai-ref="${info.ref}"]`).first());
        elementRefCache.set(info.ref, elementRef);
        nextRefId = info.ref + 1;
      }
    } catch {
      // Cross-origin or detached frames are skipped gracefully
    }
  }

  const ariaSummary = Array.from(elementRefCache.values())
    .map((el) => el.toPromptString())
    .join('\n');

  const scrollInfo: ScrollInfo | undefined = await page
    .evaluate(() => {
      const scrollY = window.scrollY || window.pageYOffset || 0;
      const scrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight || 0;
      const clientHeight = window.innerHeight || document.documentElement.clientHeight || 0;
      const maxScroll = Math.max(0, scrollHeight - clientHeight);
      const canScrollDown = scrollY < maxScroll - 10;
      const scrollPercentage = maxScroll > 0 ? Math.round((scrollY / maxScroll) * 100) : 100;

      return {
        scrollY: Math.round(scrollY),
        scrollHeight: Math.round(scrollHeight),
        clientHeight: Math.round(clientHeight),
        canScrollDown,
        scrollPercentage,
      };
    })
    .catch(() => undefined);

  return {
    url,
    title,
    ariaTreeSummary: ariaSummary,
    elements: new Map(elementRefCache),
    scrollInfo,
  };
}
