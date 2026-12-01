import type { Locator, Page } from 'playwright';

export interface FillFormOptions {
  formRef?: number;
  mode?: 'valid' | 'fuzz';
  overrides?: Record<string, string>;
}

/**
 * Analyzes form fields (optionally scoped to a specific formRef), detects semantics
 * (email, phone, name, password, date, etc.), and fills valid or fuzz payloads.
 */
export async function fillPageForm(
  page: Page,
  locatorCache: Map<number, Locator>,
  options?: FillFormOptions
): Promise<{ filledFields: Record<string, string>; message: string }> {
  const mode = options?.mode ?? 'valid';
  const overrides = options?.overrides ?? {};
  const filled: Record<string, string> = {};

  let inputs: Locator;
  if (options?.formRef !== undefined && locatorCache.has(options.formRef)) {
    const formOrChild = locatorCache.get(options.formRef)!;
    const tagName = await formOrChild
      .evaluate((el) => el.tagName.toLowerCase())
      .catch(() => '');
    const scope =
      tagName === 'form'
        ? formOrChild
        : formOrChild.locator('xpath=ancestor-or-self::form[1]');
    const scopeCount = await scope.count().catch(() => 0);
    if (scopeCount > 0) {
      inputs = scope.first().locator('input:not([type="hidden"]), textarea, select');
    } else {
      inputs = formOrChild.locator('input:not([type="hidden"]), textarea, select');
    }
  } else {
    inputs = page.locator('form input:not([type="hidden"]), form textarea, form select, input:not([type="hidden"]), textarea, select');
  }

  const count = await inputs.count();

  for (let i = 0; i < count; i++) {
    const field = inputs.nth(i);
    try {
      const isVis = await field.isVisible({ timeout: 200 }).catch(() => false);
      if (!isVis) continue;

      const info = await field
        .evaluate((el) => {
          const input = el as HTMLInputElement;
          const select = el as HTMLSelectElement;
          return {
            tag: el.tagName.toLowerCase(),
            type: (input.type || 'text').toLowerCase(),
            nameAttr: input.name || '',
            idAttr: input.id || '',
            placeholderAttr: input.getAttribute('placeholder') || '',
            name: input.name || input.id || input.getAttribute('placeholder') || '',
            disabled: input.disabled || input.readOnly,
            options: select.options ? Array.from(select.options).map((o) => o.value || o.text) : [],
          };
        })
        .catch(() => null);

      if (!info || info.disabled) continue;
      if (info.type === 'submit' || info.type === 'button' || info.type === 'image' || info.type === 'reset') {
        continue;
      }

      const key = info.name || `field_${i + 1}`;
      let valueToFill =
        overrides[key] ??
        overrides[info.nameAttr] ??
        overrides[info.idAttr] ??
        overrides[info.placeholderAttr] ??
        '';

      if (!valueToFill) {
        const lower = key.toLowerCase();
        if (info.type === 'checkbox') {
          const shouldCheck = mode === 'valid';
          if (shouldCheck) await field.check({ timeout: 1000 }).catch(() => {});
          else await field.uncheck({ timeout: 1000 }).catch(() => {});
          filled[key] = shouldCheck ? 'checked' : 'unchecked';
          continue;
        }

        if (info.tag === 'select') {
          const firstOpt = info.options.find((o) => o && o !== '') || info.options[0];
          if (firstOpt) {
            await field.selectOption(firstOpt, { timeout: 1000 }).catch(() => {});
            filled[key] = firstOpt;
          }
          continue;
        }

        if (info.type === 'email' || lower.includes('email')) {
          valueToFill = mode === 'fuzz' ? '<script>alert("xss")</script>' : `test.${Date.now().toString(36)}@example.com`;
        } else if (info.type === 'password' || lower.includes('pass')) {
          valueToFill = mode === 'fuzz' ? '' : 'P@ssw0rd123!Secure';
        } else if (info.type === 'tel' || lower.includes('phone') || lower.includes('mobile')) {
          valueToFill = mode === 'fuzz' ? 'not-a-phone-number-00000000000000000000' : '+12025550199';
        } else if (info.type === 'number' || lower.includes('age') || lower.includes('qty') || lower.includes('amount')) {
          valueToFill = mode === 'fuzz' ? '-999999' : '42';
        } else if (info.type === 'date' || lower.includes('date') || lower.includes('dob') || lower.includes('birth')) {
          valueToFill = mode === 'fuzz' ? '9999-99-99' : '2000-01-15';
        } else if (lower.includes('name') || lower.includes('user') || lower.includes('author')) {
          valueToFill = mode === 'fuzz' ? 'A'.repeat(300) : 'Jane Doe QA Tester';
        } else if (lower.includes('search') || lower.includes('query') || lower.includes('q')) {
          valueToFill = mode === 'fuzz' ? "' OR '1'='1' --" : 'Test Query Automation';
        } else if (lower.includes('url') || lower.includes('website') || lower.includes('link')) {
          valueToFill = mode === 'fuzz' ? 'javascript:void(0)' : 'https://example.com';
        } else if (
          info.tag === 'textarea' ||
          lower.includes('message') ||
          lower.includes('comment') ||
          lower.includes('bio') ||
          lower.includes('desc')
        ) {
          valueToFill =
            mode === 'fuzz'
              ? '<h1>fuzz_injection</h1>'.repeat(10)
              : 'This is an automated test message for form validation verification.';
        } else {
          valueToFill = mode === 'fuzz' ? '<img src=x onerror=alert(1)>' : 'Automated QA Value';
        }
      }

      await field.fill(valueToFill, { timeout: 2000 }).catch(async () => {
        await field.click({ timeout: 1000 }).catch(() => {});
        await page.keyboard.type(valueToFill).catch(() => {});
      });
      filled[key] = valueToFill;
    } catch {
      // Continue filling next field
    }
  }

  const fieldCount = Object.keys(filled).length;
  const msg = `Auto-filled ${fieldCount} form fields in [${mode.toUpperCase()}] mode.`;
  return { filledFields: filled, message: msg };
}
