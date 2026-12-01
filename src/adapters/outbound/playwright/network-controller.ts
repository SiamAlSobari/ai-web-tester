import type { CDPSession, Page } from 'playwright';
import type { MockRouteOptions } from '../../../domain/interfaces/browser-driver.interface.js';

export type NetworkProfile = 'Fast 3G' | 'Slow 3G' | 'Offline';

/**
 * Applies Chrome DevTools Protocol network throttling or offline emulation.
 */
export async function applyCdpNetworkProfile(
  page: Page,
  existingCdp: CDPSession | null,
  profile: NetworkProfile
): Promise<CDPSession | null> {
  try {
    if (existingCdp) {
      await existingCdp.detach().catch(() => {});
    }
    const cdp = await page.context().newCDPSession(page);
    if (profile === 'Offline') {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
      });
    } else if (profile === 'Slow 3G') {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 400,
        downloadThroughput: (500 * 1024) / 8,
        uploadThroughput: (500 * 1024) / 8,
      });
    } else if (profile === 'Fast 3G') {
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 150,
        downloadThroughput: (1.6 * 1024 * 1024) / 8,
        uploadThroughput: (750 * 1024) / 8,
      });
    }
    return cdp;
  } catch {
    return null;
  }
}

/**
 * Registers a Playwright route mock for simulating API responses and error states.
 */
export async function registerRouteMock(page: Page, options: MockRouteOptions): Promise<void> {
  const status = options.status ?? 200;
  const contentType =
    options.contentType ?? (typeof options.body === 'object' ? 'application/json' : 'text/plain');
  const body = typeof options.body === 'object' ? JSON.stringify(options.body) : (options.body ?? '');
  const methodFilter = options.method?.toUpperCase();

  await page.route(options.urlPattern, async (route) => {
    const req = route.request();
    if (methodFilter && req.method().toUpperCase() !== methodFilter) {
      await route.fallback();
      return;
    }
    await route.fulfill({ status, contentType, body });
  });
}

/**
 * Unregisters route mocks matching a pattern or all route mocks.
 */
export async function unregisterRouteMock(page: Page, urlPattern?: string): Promise<void> {
  if (urlPattern) {
    await page.unroute(urlPattern);
  } else {
    await page.unrouteAll();
  }
}
