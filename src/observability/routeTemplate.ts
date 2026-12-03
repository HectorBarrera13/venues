import type { Request } from 'express';

const PROBE_PATHS = new Set(['/health', '/ready', '/venues/health', '/venues/ready']);

function stripTrailingSlash(value: string): string {
  if (value.length > 1 && value.endsWith('/')) {
    return value.slice(0, -1);
  }
  return value;
}

/**
 * Reconstructs the Express route template (e.g. `/venues/:id/map`, `/venues/:id`)
 * without leaking parameter values, raw URLs, or query strings.
 */
export function resolveRouteTemplate(req?: Partial<Request>): string {
  const routePath = req?.route && typeof req.route.path === 'string' ? req.route.path : undefined;
  if (!routePath) {
    return 'unmatched';
  }

  let baseUrl = typeof req?.baseUrl === 'string' ? req.baseUrl : '';

  // Express populates `req.baseUrl` with the concrete matched prefix when a router
  // is mounted under a parameterized path like `/venues/:id/map`.
  if (baseUrl) {
    baseUrl = baseUrl.replace(/^(\/(?:api\/)?venues)\/[^/]+(\/map)$/, '$1/:id$2');

    const params = req?.params;
    if (params && typeof params === 'object') {
      for (const [key, rawValue] of Object.entries(params)) {
        if (typeof rawValue !== 'string' || !rawValue || routePath.includes(`:${key}`)) {
          continue;
        }
        const segments = baseUrl.split('/');
        baseUrl = segments
          .map((segment, index) => (index > 1 && segment === rawValue ? `:${key}` : segment))
          .join('/');
      }
    }
  }

  const combined =
    routePath === '/'
      ? baseUrl || '/'
      : `${stripTrailingSlash(baseUrl)}${routePath.startsWith('/') ? routePath : `/${routePath}`}`;

  return stripTrailingSlash(combined) || '/';
}

/**
 * Returns true for unauthenticated health/readiness probes so logs can filter
 * them down to `debug` level without flooding Loki.
 */
export function isProbeRoute(req?: Partial<Request>): boolean {
  const template = resolveRouteTemplate(req);
  if (PROBE_PATHS.has(template)) {
    return true;
  }

  const rawUrl = typeof req?.originalUrl === 'string' ? req.originalUrl : typeof req?.url === 'string' ? req.url : '';
  const pathOnly = stripTrailingSlash(rawUrl.split('?')[0] ?? '');
  return PROBE_PATHS.has(pathOnly);
}
