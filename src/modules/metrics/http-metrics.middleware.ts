import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { performance } from 'node:perf_hooks';
import { MetricsService } from './metrics.service';

function extractPathname(url: string | undefined): string {
  if (!url) return '';
  const qIdx = url.indexOf('?');
  const hIdx = url.indexOf('#');
  let end = url.length;
  if (qIdx !== -1 && qIdx < end) end = qIdx;
  if (hIdx !== -1 && hIdx < end) end = hIdx;
  return url.slice(0, end);
}

function shouldSkipPath(pathname: string): boolean {
  return (
    pathname === '/api/v1/internal/metrics' ||
    pathname === '/internal/metrics' ||
    pathname === '/api-docs' ||
    pathname.startsWith('/api-docs/') ||
    pathname.startsWith('/api-docs-')
  );
}

function isWildcardRoutePath(routePath: string): boolean {
  return (
    routePath === '*' ||
    routePath === '/*' ||
    /^\/?\*[^/]*$/.test(routePath) ||
    /^\/?\{\*[^}]+\}$/.test(routePath)
  );
}

function resolveRouteTemplate(req: Request): string {
  const route = req.route as { path?: unknown } | undefined;
  const routePath = typeof route?.path === 'string' ? route.path : undefined;
  if (!routePath || isWildcardRoutePath(routePath)) return 'UNMATCHED';
  const baseUrl = typeof req.baseUrl === 'string' ? req.baseUrl : '';
  const combined = `${baseUrl}${routePath}`;
  return combined.startsWith('/') ? combined : `/${combined}`;
}

@Injectable()
export class HttpMetricsMiddleware implements NestMiddleware {
  constructor(private readonly metrics: MetricsService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const pathname = extractPathname(req.originalUrl ?? req.url);
    if (shouldSkipPath(pathname)) {
      next();
      return;
    }

    const startedAt = performance.now();
    res.on('finish', () => {
      try {
        const durationMs = performance.now() - startedAt;
        const routeTemplate = resolveRouteTemplate(req);
        const errorCode = res.locals?.errorCode;
        this.metrics.recordHttp({
          method: req.method,
          routeTemplate,
          statusCode: res.statusCode,
          errorCode,
          durationMs,
        });
      } catch {
        // Never allow metrics collection to throw or interfere with responses.
      }
    });

    next();
  }
}
