import { diag, DiagConsoleLogger, DiagLogLevel, propagation } from '@opentelemetry/api';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { MongoDBInstrumentation } from '@opentelemetry/instrumentation-mongodb';
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';
import { defaultResource, resourceFromAttributes } from '@opentelemetry/resources';
import { AggregationType, InstrumentType, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { HTTP_DURATION_BUCKETS } from './observability/httpMetrics';

let sdk: NodeSDK | undefined;
let initialized = false;
let shutdownRegistered = false;

function buildPropagator(): CompositePropagator {
  return new CompositePropagator({
    propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
  });
}

function normalizeEndpoint(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Bootstraps OpenTelemetry tracing and W3C propagation before Express or MongoDB
 * are imported. Safe and idempotent when loaded via both `node --import` and
 * `import './instrumentation'` in `src/server.ts`.
 *
 * When `OTEL_EXPORTER_OTLP_ENDPOINT` is unset, no OTLP exporters are created
 * so local dev, CI, and Jest run with zero collector or network dependencies.
 */
export function initTelemetry(): NodeSDK | undefined {
  if (initialized) {
    return sdk;
  }
  initialized = true;

  const propagator = buildPropagator();
  propagation.setGlobalPropagator(propagator);

  const endpoint = normalizeEndpoint(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);
  if (!endpoint) {
    return undefined;
  }

  const serviceName = process.env.OTEL_SERVICE_NAME?.trim() || 'venue-service';

  try {
    sdk = new NodeSDK({
      serviceName,
      resource: defaultResource().merge(
        resourceFromAttributes({
          [ATTR_SERVICE_NAME]: serviceName,
        })
      ),
      textMapPropagator: propagator,
      traceExporter: new OTLPTraceExporter({
        url: `${endpoint}/v1/traces`,
      }),
      metricReaders: [
        new PeriodicExportingMetricReader({
          exporter: new OTLPMetricExporter({
            url: `${endpoint}/v1/metrics`,
          }),
          exportIntervalMillis: 15_000,
        }),
      ],
      views: [
        {
          instrumentName: 'http.server.request.duration',
          instrumentType: InstrumentType.HISTOGRAM,
          aggregation: {
            type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
            options: {
              boundaries: HTTP_DURATION_BUCKETS,
            },
          },
        },
      ],
      instrumentations: [
        new HttpInstrumentation(),
        new ExpressInstrumentation(),
        new MongoDBInstrumentation({
          enhancedDatabaseReporting: false,
        }),
        new RuntimeNodeInstrumentation(),
      ],
    });

    sdk.start();

    if (!shutdownRegistered) {
      shutdownRegistered = true;
      const handleShutdown = () => {
        void shutdownTelemetry();
      };
      process.once('SIGTERM', handleShutdown);
      process.once('SIGINT', handleShutdown);
    }
  } catch (error) {
    diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN);
    diag.warn('OpenTelemetry initialization failed; continuing without exporter', error);
    sdk = undefined;
  }

  return sdk;
}

/** Flushes pending telemetry spans/metrics and shuts down the SDK cleanly. */
export async function shutdownTelemetry(): Promise<void> {
  const activeSdk = sdk;
  sdk = undefined;
  initialized = false;
  if (activeSdk) {
    await activeSdk.shutdown().catch(() => undefined);
  }
}

const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID);
if (!isTestEnv) {
  initTelemetry();
}
