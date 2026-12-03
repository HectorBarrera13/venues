import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import express from 'express';
import request from 'supertest';
import notFound from '../../src/middleware/notFound';
import errorHandler from '../../src/middleware/errorHandler';
import httpMetricsMiddleware from '../../src/observability/httpMetrics';

function findMetric(resourceMetrics: ResourceMetrics[], name: string) {
  for (const rm of resourceMetrics) {
    for (const sm of rm.scopeMetrics) {
      const found = sm.metrics.find((m) => m.descriptor.name === name);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

describe('HTTP RED Metrics (VEN-903)', () => {
  let exporter: InMemoryMetricExporter;
  let reader: PeriodicExportingMetricReader;
  let provider: MeterProvider;

  beforeEach(() => {
    exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    reader = new PeriodicExportingMetricReader({
      exporter,
      exportIntervalMillis: 60_000,
    });
    provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
  });

  afterEach(async () => {
    await provider.shutdown();
    metrics.disable();
  });

  it('records http.server.request.duration with Express route template and never raw IDs or paths', async () => {
    const testApp = express();
    testApp.use(httpMetricsMiddleware);

    const venueRouter = express.Router();
    venueRouter.get('/:id', (_req, res) => res.status(200).json({ id: 'ok' }));
    testApp.use('/venues', venueRouter);

    const mapRouter = express.Router({ mergeParams: true });
    mapRouter.post('/', (_req, res) => res.status(201).json({ version: 1 }));
    testApp.use('/venues/:id/map', mapRouter);

    testApp.use(notFound);
    testApp.use(errorHandler);

    const rawId = '550e8400-e29b-41d4-a716-446655440000';
    await request(testApp).get(`/venues/${rawId}?secret=123`).expect(200);
    await request(testApp).post(`/venues/${rawId}/map`).expect(201);
    await request(testApp).get('/unknown-path-with-id-999').expect(404);

    await reader.forceFlush();
    const collected = exporter.getMetrics();

    const durationMetric = findMetric(collected, 'http.server.request.duration');
    expect(durationMetric).toBeDefined();

    const dataPoints = durationMetric?.dataPoints ?? [];
    const routes = dataPoints.map((dp) => dp.attributes['http.route']);
    expect(routes).toContain('/venues/:id');
    expect(routes).toContain('/venues/:id/map');
    expect(routes).toContain('unmatched');

    for (const dp of dataPoints) {
      const route = String(dp.attributes['http.route']);
      expect(route).not.toContain(rawId);
      expect(route).not.toContain('secret');
      expect(route).not.toContain('unknown-path-with-id-999');
    }

    const activeMetric = findMetric(collected, 'http.server.active_requests');
    expect(activeMetric).toBeDefined();
    for (const dp of activeMetric?.dataPoints ?? []) {
      expect(dp.value).toBe(0);
    }
  });
});
