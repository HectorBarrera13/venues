import { metrics, type Histogram, type Meter, type UpDownCounter } from '@opentelemetry/api';
import type { RequestHandler } from 'express';
import { resolveRouteTemplate } from './routeTemplate';

export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

interface HttpInstruments {
  requestDuration: Histogram;
  activeRequests: UpDownCounter;
}

const instrumentCache = new WeakMap<Meter, HttpInstruments>();

function getHttpInstruments(): HttpInstruments {
  const meter = metrics.getMeter('venue-service');
  const existing = instrumentCache.get(meter);
  if (existing) {
    return existing;
  }

  const created: HttpInstruments = {
    requestDuration: meter.createHistogram('http.server.request.duration', {
      description: 'Duration of HTTP server requests',
      unit: 's',
      advice: {
        explicitBucketBoundaries: HTTP_DURATION_BUCKETS,
      },
    }),
    activeRequests: meter.createUpDownCounter('http.server.active_requests', {
      description: 'Number of active HTTP server requests',
      unit: '{request}',
    }),
  };

  instrumentCache.set(meter, created);
  return created;
}

/**
 * Records OTel semantic-convention HTTP RED metrics (`http.server.request.duration`
 * and `http.server.active_requests`) using only the bounded Express route template
 * for `http.route`.
 */
export const httpMetricsMiddleware: RequestHandler = (req, res, next) => {
  const { requestDuration, activeRequests } = getHttpInstruments();
  const method = req.method;
  const startNs = process.hrtime.bigint();
  let completed = false;

  activeRequests.add(1, { 'http.request.method': method });

  const finalize = (recordDuration: boolean) => {
    if (completed) {
      return;
    }
    completed = true;
    activeRequests.add(-1, { 'http.request.method': method });

    if (recordDuration) {
      const durationSeconds = Number(process.hrtime.bigint() - startNs) / 1e9;
      requestDuration.record(durationSeconds, {
        'http.request.method': method,
        'http.route': resolveRouteTemplate(req),
        'http.response.status_code': res.statusCode,
      });
    }
  };

  res.once('finish', () => finalize(true));
  res.once('close', () => finalize(false));

  next();
};

export default httpMetricsMiddleware;
