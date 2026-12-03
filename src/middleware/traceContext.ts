import { context, isSpanContextValid, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import type { RequestHandler } from 'express';

const fallbackPropagator = new W3CTraceContextPropagator();

/**
 * Formats a W3C `traceresponse` header value (`00-<trace-id>-<span-id>-<flags>`).
 */
export function formatTraceResponse(traceId: string, spanId: string, traceFlags: number): string {
  const flagsHex = (traceFlags & 0xff).toString(16).padStart(2, '0');
  return `00-${traceId}-${spanId}-${flagsHex}`;
}

/**
 * Propagates W3C trace context into response headers (`traceresponse` and
 * `X-Trace-Id`) and ensures an incoming `traceparent` header still establishes an
 * active trace context for log correlation even when no OTel collector is configured.
 */
export const traceContextMiddleware: RequestHandler = (req, res, next) => {
  const activeSpanContext = trace.getActiveSpan()?.spanContext();
  if (activeSpanContext && isSpanContextValid(activeSpanContext)) {
    res.setHeader(
      'traceresponse',
      formatTraceResponse(activeSpanContext.traceId, activeSpanContext.spanId, activeSpanContext.traceFlags)
    );
    res.setHeader('X-Trace-Id', activeSpanContext.traceId);
    next();
    return;
  }

  // Fallback when no SDK TracerProvider is active (e.g., local dev without collector):
  // extract incoming W3C traceparent so logs and response headers still correlate.
  const extracted =
    propagation.extract(ROOT_CONTEXT, req.headers) !== ROOT_CONTEXT
      ? propagation.extract(ROOT_CONTEXT, req.headers)
      : fallbackPropagator.extract(ROOT_CONTEXT, req.headers, {
          get: (carrier, key) => carrier[key],
          keys: (carrier) => Object.keys(carrier),
        });

  const extractedSpanContext = trace.getSpanContext(extracted);
  if (extractedSpanContext && isSpanContextValid(extractedSpanContext)) {
    res.setHeader(
      'traceresponse',
      formatTraceResponse(
        extractedSpanContext.traceId,
        extractedSpanContext.spanId,
        extractedSpanContext.traceFlags
      )
    );
    res.setHeader('X-Trace-Id', extractedSpanContext.traceId);
    context.with(extracted, () => next());
    return;
  }

  next();
};

export default traceContextMiddleware;
