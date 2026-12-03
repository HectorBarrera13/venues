import { Writable } from 'node:stream';
import express from 'express';
import request from 'supertest';
import ApiError from '../../src/errors/ApiError';
import { createErrorHandler } from '../../src/middleware/errorHandler';
import { createHttpLogger, createLogger, resolveLogLevel } from '../../src/observability/logger';
import { resolveRouteTemplate } from '../../src/observability/routeTemplate';

function createMemoryStream(): { stream: Writable; entries: () => Record<string, unknown>[]; raw: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  return {
    stream,
    raw: () => chunks.join(''),
    entries: () =>
      chunks
        .join('')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('Structured JSON Logger (VEN-901)', () => {
  it('defaults LOG_LEVEL to silent in Jest/test and info otherwise', () => {
    expect(resolveLogLevel({ NODE_ENV: 'test' })).toBe('silent');
    expect(resolveLogLevel({ JEST_WORKER_ID: '1' })).toBe('silent');
    expect(resolveLogLevel({ NODE_ENV: 'production' })).toBe('info');
    expect(resolveLogLevel({ NODE_ENV: 'test', LOG_LEVEL: 'debug' })).toBe('debug');
  });

  it('emits valid single-line JSON with service, env, ISO time, string level and msg', () => {
    const capture = createMemoryStream();
    const log = createLogger({ level: 'info', destination: capture.stream });

    log.info({ port: 3000 }, 'Server listening');

    const [entry] = capture.entries();
    expect(entry).toMatchObject({
      level: 'info',
      msg: 'Server listening',
      service: 'venue-service',
      port: 3000,
    });
    expect(typeof entry.env).toBe('string');
    expect(typeof entry.time).toBe('string');
    expect(Number.isNaN(Date.parse(String(entry.time)))).toBe(false);
  });

  it('redacts authorization and cookie fields in log payloads', () => {
    const capture = createMemoryStream();
    const log = createLogger({ level: 'info', destination: capture.stream });

    log.info(
      {
        authorization: 'Bearer secret-top-level',
        cookie: 'session=secret-top-level',
        req: { headers: { authorization: 'Bearer secret-header', cookie: 'session=secret-cookie' } },
      },
      'auth check'
    );

    const output = capture.raw();
    expect(output).not.toContain('secret-top-level');
    expect(output).not.toContain('secret-header');
    expect(output).not.toContain('secret-cookie');

    const [entry] = capture.entries();
    expect(entry.authorization).toBe('[REDACTED]');
    expect(entry.cookie).toBe('[REDACTED]');
  });

  it('resolves parameterized route templates without leaking IDs', () => {
    expect(
      resolveRouteTemplate({
        baseUrl: '/venues/550e8400-e29b-41d4-a716-446655440000/map',
        route: { path: '/' },
        params: { id: '550e8400-e29b-41d4-a716-446655440000' },
      })
    ).toBe('/venues/:id/map');

    expect(
      resolveRouteTemplate({
        baseUrl: '/venues',
        route: { path: '/:id' },
        params: { id: 'venue-123' },
      })
    ).toBe('/venues/:id');

    expect(resolveRouteTemplate({})).toBe('unmatched');
  });

  it('logs HTTP requests with method, route template, status, duration_ms and user_id without body or tokens', async () => {
    const capture = createMemoryStream();
    const log = createLogger({ level: 'debug', destination: capture.stream });

    const testApp = express();
    testApp.use(createHttpLogger(log));
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      req.user = { userId: 'owner-42', role: 'VENUE_OWNER' };
      next();
    });

    const mapRouter = express.Router({ mergeParams: true });
    mapRouter.post('/', (_req, res) => {
      res.status(201).json({ version: 1 });
    });
    testApp.use('/venues/:id/map', mapRouter);
    testApp.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));
    testApp.get('/venues/ready', (_req, res) => res.status(200).json({ status: 'ready' }));

    await request(testApp)
      .post('/venues/secret-venue-uuid/map')
      .set('Authorization', 'Bearer super-secret-jwt-token')
      .set('Cookie', 'sid=super-secret-cookie')
      .send({ sensitiveMapPayload: 'huge-seat-map-data' })
      .expect(201);

    await request(testApp).get('/health').expect(200);
    await request(testApp).get('/venues/ready').expect(200);

    const output = capture.raw();
    expect(output).not.toContain('super-secret-jwt-token');
    expect(output).not.toContain('super-secret-cookie');
    expect(output).not.toContain('huge-seat-map-data');
    expect(output).not.toContain('secret-venue-uuid');

    const entries = capture.entries();
    const mapEntry = entries.find((e) => e.route === '/venues/:id/map');
    expect(mapEntry).toBeDefined();
    expect(mapEntry).toMatchObject({
      level: 'info',
      method: 'POST',
      route: '/venues/:id/map',
      status: 201,
      user_id: 'owner-42',
    });
    expect(typeof mapEntry?.duration_ms).toBe('number');

    const healthEntry = entries.find((e) => e.route === '/health');
    expect(healthEntry?.level).toBe('debug');
    const readyEntry = entries.find((e) => e.route === '/venues/ready');
    expect(readyEntry?.level).toBe('debug');
  });

  it('logs 5xx at error with stack and 4xx at warn without stack in errorHandler', () => {
    const capture = createMemoryStream();
    const log = createLogger({ level: 'debug', destination: capture.stream });
    const handler = createErrorHandler(log);

    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    } as unknown as express.Response;
    const next = jest.fn();

    handler(ApiError.badRequest('Bad venue input'), { method: 'POST' } as express.Request, res, next);
    handler(new Error('Mongo exploded'), { method: 'GET' } as express.Request, res, next);

    const [warnEntry, errorEntry] = capture.entries();
    expect(warnEntry.level).toBe('warn');
    expect(warnEntry.status).toBe(400);
    expect(warnEntry.err).toBeUndefined();

    expect(errorEntry.level).toBe('error');
    expect(errorEntry.status).toBe(500);
    expect((errorEntry.err as Record<string, unknown>)?.stack).toContain('Mongo exploded');
  });
});
