import { Writable } from 'node:stream';
import type { Request, Response } from 'express';
import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

// Register OTel providers and HttpInstrumentation before loading express/supertest/http
// so instrumentation-http patches Node's http module cleanly.
const contextManager = new AsyncLocalStorageContextManager();
contextManager.enable();
context.setGlobalContextManager(contextManager);

propagation.setGlobalPropagator(
  new CompositePropagator({
    propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
  })
);

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
});
trace.setGlobalTracerProvider(provider);

const http = require('http') as typeof import('node:http');
const express = require('express') as typeof import('express');
const request = require('supertest') as typeof import('supertest');
import { initTelemetry, shutdownTelemetry } from '../../src/instrumentation';
import corsMiddleware from '../../src/middleware/cors';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import traceContextMiddleware from '../../src/middleware/traceContext';
import { createHttpLogger, createLogger } from '../../src/observability/logger';
import ApiError from '../../src/errors/ApiError';

describe('Distributed Tracing & W3C Propagation (VEN-902)', () => {
  afterEach(() => {
    exporter.reset();
  });

  afterAll(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
    await shutdownTelemetry();
  });

  it('returns undefined and makes no network calls when OTEL_EXPORTER_OTLP_ENDPOINT is unset', () => {
    const prev = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    try {
      expect(initTelemetry()).toBeUndefined();
    } finally {
      if (prev !== undefined) {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prev;
      }
    }
  });

  it('propagates incoming traceparent to traceresponse, X-Trace-Id, CORS expose headers, and log lines', async () => {
    const chunks: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString('utf8'));
        callback();
      },
    });
    const log = createLogger({ level: 'info', destination });

    const testApp = express();
    testApp.use(corsMiddleware);
    testApp.use(traceContextMiddleware);
    testApp.use(createHttpLogger(log));
    testApp.get('/venues/:id', (_req, res) => {
      log.info('inside route handler');
      res.status(200).json({ ok: true });
    });

    const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const incomingSpanId = '00f067aa0ba902b7';
    const traceparent = `00-${incomingTraceId}-${incomingSpanId}-01`;

    const response = await request(testApp)
      .get('/venues/v-1')
      .set('Origin', 'http://localhost:5173')
      .set('traceparent', traceparent)
      .expect(200);

    expect(response.headers['x-trace-id']).toBe(incomingTraceId);
    expect(response.headers.traceresponse).toMatch(new RegExp(`^00-${incomingTraceId}-[0-9a-f]{16}-01$`));
    expect(response.headers['access-control-expose-headers']).toContain('traceresponse');
    expect(response.headers['access-control-expose-headers']).toContain('X-Trace-Id');

    const logEntries = chunks
      .join('')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(logEntries.length).toBeGreaterThanOrEqual(2);
    for (const entry of logEntries) {
      expect(entry.trace_id).toBe(incomingTraceId);
      expect(typeof entry.span_id).toBe('string');
      expect(String(entry.span_id)).toHaveLength(16);
    }
  });

  it('marks active span as ERROR and records exception on 5xx, but not on 4xx', () => {
    const capture = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const log = createLogger({ level: 'silent', destination: capture });
    const handler = createErrorHandler(log);
    const tracer = trace.getTracer('tracing-test');

    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    } as unknown as Response;
    const next = jest.fn();

    tracer.startActiveSpan('op-4xx', (span) => {
      handler(ApiError.badRequest('bad input'), { method: 'POST' } as Request, res, next);
      span.end();
    });

    tracer.startActiveSpan('op-5xx', (span) => {
      handler(new Error('unexpected failure'), { method: 'GET' } as Request, res, next);
      span.end();
    });

    const spans = exporter.getFinishedSpans();
    const span4xx = spans.find((s) => s.name === 'op-4xx');
    const span5xx = spans.find((s) => s.name === 'op-5xx');

    expect(span4xx?.status.code).toBe(SpanStatusCode.UNSET);
    expect(span4xx?.events).toHaveLength(0);

    expect(span5xx?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span5xx?.status.message).toBe('unexpected failure');
    expect(span5xx?.events.some((e) => e.name === 'exception')).toBe(true);
  });

  it('injects traceparent into outbound HTTP requests automatically', async () => {
    const httpInstrumentation = new HttpInstrumentation();
    const unregister = registerInstrumentations({
      instrumentations: [httpInstrumentation],
      tracerProvider: provider,
    });
    const [httpModuleDef] = httpInstrumentation.init();
    const patchedHttp = httpModuleDef.patch(http) as typeof import('node:http');

    let receivedTraceparent: string | undefined;
    const server = patchedHttp.createServer((req, res) => {
      const header = req.headers.traceparent;
      receivedTraceparent = Array.isArray(header) ? header[0] : header;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected TCP address');
      }

      const tracer = trace.getTracer('outbound-test');
      await tracer.startActiveSpan('parent-span', async (span) => {
        const expectedTraceId = span.spanContext().traceId;
        await new Promise<void>((resolve, reject) => {
          const req = patchedHttp.get(`http://127.0.0.1:${address.port}/ping`, (res) => {
            res.resume();
            res.on('end', resolve);
          });
          req.on('error', reject);
        });
        span.end();
        expect(receivedTraceparent).toMatch(new RegExp(`^00-${expectedTraceId}-[0-9a-f]{16}-01$`));
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      httpModuleDef.unpatch?.(patchedHttp);
      unregister();
    }
  });
});
