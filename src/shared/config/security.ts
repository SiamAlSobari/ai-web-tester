import { SecurityViolationError } from '../errors/domain-errors.js';

export interface SecurityConfig {
  allowedHosts?: string[];
  blockPrivateNetwork?: boolean;
  allowFileProtocol?: boolean;
}

function hostMatchesPattern(host: string, pattern: string): boolean {
  if (pattern === host) return true;
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return false;
}

export function isUrlAllowed(urlStr: string, config?: SecurityConfig): { allowed: boolean; reason?: string } {
  if (urlStr === 'about:blank') {
    return { allowed: true };
  }

  try {
    const url = new URL(urlStr);
    const protocol = url.protocol.toLowerCase();
    const isHttp = protocol === 'http:' || protocol === 'https:';
    const isAllowedFile = protocol === 'file:' && config?.allowFileProtocol === true;

    if (!isHttp && !isAllowedFile) {
      return { allowed: false, reason: `Protocol "${protocol}" is not allowed.` };
    }

    if (isAllowedFile) {
      return { allowed: true };
    }

    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');

    if (config?.allowedHosts && config.allowedHosts.length > 0) {
      for (const pattern of config.allowedHosts) {
        if (hostMatchesPattern(host, pattern.toLowerCase().replace(/^\[|\]$/g, ''))) {
          return { allowed: true };
        }
      }
      return { allowed: false, reason: `Host "${host}" not in allowedHosts whitelist [${config.allowedHosts.join(', ')}]` };
    }

    if (isMetadataHost(host)) {
      return { allowed: false, reason: `Cloud metadata / link-local host blocked: ${host}` };
    }

    if (config?.blockPrivateNetwork && isPrivateHost(host)) {
      return { allowed: false, reason: `Private network host blocked: ${host}` };
    }

    return { allowed: true };
  } catch {
    return { allowed: false, reason: `Invalid URL: ${urlStr}` };
  }
}

function isMetadataHost(host: string): boolean {
  return host === '169.254.169.254' || host.startsWith('169.254.');
}

function isPrivateHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    /^127\./.test(host) ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^fe80:/i.test(host) ||
    /^::ffff:(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[0-1])\.)/i.test(host)
  );
}

export function assertUrlAllowed(urlStr: string, config?: SecurityConfig): void {
  const result = isUrlAllowed(urlStr, config);
  if (!result.allowed) {
    throw new SecurityViolationError(result.reason || `URL not allowed: ${urlStr}`, { url: urlStr, allowedHosts: config?.allowedHosts });
  }
}
