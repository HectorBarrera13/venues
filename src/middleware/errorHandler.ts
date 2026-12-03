import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { ErrorRequestHandler } from 'express';
import type { Logger } from 'pino';
import { VenueValidationError } from '../entities/Venue';
import ApiError, { type ApiErrorDetails } from '../errors/ApiError';
import { logger } from '../observability/logger';
import { resolveRouteTemplate } from '../observability/routeTemplate';

export interface HttpError {
  status: number;
  message: string;
  details?: ApiErrorDetails;
}

/**
 * Maps any thrown value onto the HTTP status, message and extra body fields the client must observe.
 * `ApiError` carries its own status; errors raised by third-party code (the
 * body parsers, ...) may expose `status` or `statusCode`, and anything unknown
 * degrades to 500 without leaking internals.
 */
export function toHttpError(error: unknown): HttpError {
  if (error instanceof VenueValidationError) {
    return toHttpError(ApiError.validation(error.errors));
  }

  if (error instanceof ApiError) {
    return error.details
      ? { status: error.status, message: error.message, details: error.details }
      : { status: error.status, message: error.message };
  }

  const candidate = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const rawStatus = candidate.status ?? candidate.statusCode;
  const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : 500;

  const message =
    status === 500 && !(error instanceof Error)
      ? 'Internal Server Error'
      : typeof candidate.message === 'string' && candidate.message
        ? candidate.message
        : 'Internal Server Error';

  return { status, message };
}

/**
 * Builds an Express error handler that logs 5xx errors with stack traces at
 * `error` level and 4xx errors without stack traces at `warn` level.
 */
export function createErrorHandler(targetLogger: Logger = logger): ErrorRequestHandler {
  return (error, req, res, _next) => {
    const { status, message, details } = toHttpError(error);
    const context = {
      status,
      ...(req?.method ? { method: req.method } : {}),
      route: resolveRouteTemplate(req),
      ...(req?.user?.userId ? { user_id: req.user.userId } : {}),
    };

    if (status >= 500) {
      const err = error instanceof Error ? error : new Error(message);
      const activeSpan = trace.getActiveSpan();
      if (activeSpan) {
        activeSpan.recordException(err);
        activeSpan.setStatus({ code: SpanStatusCode.ERROR, message });
      }
      targetLogger.error(
        {
          ...context,
          err,
        },
        message
      );
    } else {
      targetLogger.warn(context, message);
    }

    res.status(status).json({ ...details, error: message });
  };
}

/**
 * Single place where an error becomes an HTTP response.
 * Controllers only forward errors here.
 */
export const errorHandler: ErrorRequestHandler = createErrorHandler();

export default errorHandler;