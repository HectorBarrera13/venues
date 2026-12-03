import { context, isSpanContextValid, trace } from '@opentelemetry/api';
import type { Request, RequestHandler, Response } from 'express';
import pino, { type DestinationStream, type Logger } from 'pino';
import pinoHttp from 'pino-http';
import { isProbeRoute, resolveRouteTemplate } from './routeTemplate';

export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'headers.cookie',
  'authorization',
  'cookie',
];

export interface CreateLoggerOptions {
  level?: string;
  destination?: DestinationStream;
  mixin?: () => Record<string, unknown>;
}

/**
 * Resolves the log level from `LOG_LEVEL`, defaulting to `silent` in Jest/test
 * environments and `info` everywhere else.
 */
export function resolveLogLevel(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.LOG_LEVEL?.trim();
  if (configured) {
    return configured;
  }
  if (env.NODE_ENV === 'test' || Boolean(env.JEST_WORKER_ID)) {
    return 'silent';
  }
  return 'info';
}

/**
 * Injects active OpenTelemetry `trace_id` and `span_id` into log lines so
 * Grafana Tempo → Loki trace-to-logs queries correlate seamlessly.
 */
export function traceLogMixin(): Record<string, unknown> {
  const spanContext = trace.getSpanContext(context.active());
  if (!spanContext || !isSpanContextValid(spanContext)) {
    return {};
  }
  return {
    trace_id: spanContext.traceId,
    span_id: spanContext.spanId,
  };
}

/**
 * Builds a structured JSON logger writing one object per line to stdout (or a
 * provided destination stream in tests).
 */
export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const mixin = options.mixin ?? traceLogMixin;
  const config: pino.LoggerOptions = {
    level: options.level ?? resolveLogLevel(),
    base: {
      service: process.env.OTEL_SERVICE_NAME || 'venue-service',
      env: process.env.NODE_ENV || 'development',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
    redact: {
      paths: LOG_REDACT_PATHS,
      censor: '[REDACTED]',
    },
    mixin,
  };

  return options.destination ? pino(config, options.destination) : pino(config);
}

export const logger: Logger = createLogger();

/**
 * Express HTTP request logger emitting one JSON line per completed request
 * without headers, cookies, or request bodies.
 */
export function createHttpLogger(targetLogger: Logger = logger): RequestHandler {
  return pinoHttp({
    logger: targetLogger,
    autoLogging: true,
    serializers: {
      req: () => undefined,
      res: () => undefined,
    },
    customAttributeKeys: {
      responseTime: 'duration_ms',
    },
    customLogLevel(req, res, error) {
      if (isProbeRoute(req as Partial<Request>)) {
        return 'debug';
      }
      if (error || res.statusCode >= 500) {
        return 'error';
      }
      if (res.statusCode >= 400) {
        return 'warn';
      }
      return 'info';
    },
    customProps(req, res) {
      const expressReq = req as Request;
      const expressRes = res as Response;
      return {
        method: expressReq.method,
        route: resolveRouteTemplate(expressReq),
        status: expressRes.statusCode,
        ...(expressReq.user?.userId ? { user_id: expressReq.user.userId } : {}),
      };
    },
    customSuccessMessage() {
      return 'request completed';
    },
    customErrorMessage() {
      return 'request failed';
    },
  });
}
