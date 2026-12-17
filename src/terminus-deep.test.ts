import { describe, test, expect, afterEach } from 'bun:test';
import { HealthCheckService } from './health-check.service';
import { DatabaseHealthIndicator } from './health-indicators/database.indicator';
import { HttpHealthIndicator } from './health-indicators/http.indicator';
import { MemoryHealthIndicator } from './health-indicators/memory.indicator';
import { TerminusModule, TERMINUS_OPTIONS, HEALTH_CHECK_SERVICE } from './terminus.module';
import type { TerminusModuleOptions } from './interfaces/health.interface';

describe('DatabaseHealthIndicator', () => {
  test('reports down when connection is not initialized', async () => {
    const indicator = new DatabaseHealthIndicator();
    const result = await indicator.pingCheck('db', { isInitialized: false });
    expect(result).toEqual({ db: { status: 'down', message: 'Database not initialized' } });
  });

  test('queries initialized connections and reports response time', async () => {
    const indicator = new DatabaseHealthIndicator();
    let query = '';
    const result = await indicator.pingCheck('db', {
      isInitialized: true,
      query: async (sql: string) => { query = sql; return [{ 1: 1 }]; },
    });
    expect(query).toBe('SELECT 1');
    expect(result.db.status).toBe('up');
    expect(result.db.details?.responseTime).toMatch(/^\d+ms$/);
  });

  test('supports connections without isInitialized using query or ping', async () => {
    const indicator = new DatabaseHealthIndicator();
    const queryOnly = await indicator.pingCheck('db', { query: async () => {} });
    expect(queryOnly.db.status).toBe('up');
    let pinged = false;
    const pingOnly = await indicator.pingCheck('cache', { ping: async () => { pinged = true; } });
    expect(pingOnly.cache.status).toBe('up');
    expect(pinged).toBe(true);
  });

  test('connection without query/ping is treated as healthy', async () => {
    const indicator = new DatabaseHealthIndicator();
    const result = await indicator.pingCheck('db', { isInitialized: true });
    expect(result.db.status).toBe('up');
  });

  test('query errors and timeouts mark the check down', async () => {
    const indicator = new DatabaseHealthIndicator();
    const failing = await indicator.pingCheck('db', { query: async () => { throw new Error('syntax error'); } });
    expect(failing.db).toEqual({ status: 'down', message: 'syntax error' });

    const slow = await indicator.pingCheck('db', { query: () => new Promise(() => {}) }, 10);
    expect(slow.db).toEqual({ status: 'down', message: 'Timeout' });

    const nonError = await indicator.pingCheck('db', { query: async () => { throw 'raw string'; } });
    expect(nonError.db).toEqual({ status: 'down', message: 'Database connection failed' });
  });

  test('check() throws explaining pingCheck should be used', async () => {
    await expect(new DatabaseHealthIndicator().check('db')).rejects.toThrow('Use pingCheck() method with connection parameter');
  });
});

describe('HttpHealthIndicator', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { (globalThis as any).fetch = originalFetch; });

  test('reports up when status matches expectedStatus', async () => {
    let seenUrl = '';
    (globalThis as any).fetch = async (url: string) => { seenUrl = url; return new Response('ok', { status: 200 }); };
    const indicator = new HttpHealthIndicator();
    const result = await indicator.pingCheck('api', 'https://api.test/health');
    expect(seenUrl).toBe('https://api.test/health');
    expect(result.api).toEqual({ status: 'up', details: { statusCode: 200, responseTime: 'N/A' } });
  });

  test('respects custom expectedStatus and reports mismatch as down', async () => {
    (globalThis as any).fetch = async () => new Response('no', { status: 503 });
    const indicator = new HttpHealthIndicator();
    const down = await indicator.pingCheck('api', 'https://api.test/health');
    expect(down.api.status).toBe('down');
    expect(down.api.details?.statusCode).toBe(503);

    (globalThis as any).fetch = async () => new Response('accepted', { status: 204 });
    const up = await indicator.pingCheck('api', 'https://api.test/health', { expectedStatus: 204 });
    expect(up.api.status).toBe('up');
  });

  test('fetch errors are reported as down with the error message', async () => {
    (globalThis as any).fetch = async () => { throw new Error('ECONNREFUSED'); };
    const indicator = new HttpHealthIndicator();
    const result = await indicator.pingCheck('api', 'https://api.test/health');
    expect(result.api).toEqual({ status: 'down', message: 'ECONNREFUSED' });

    (globalThis as any).fetch = async () => { throw 'non-error'; };
    const raw = await indicator.pingCheck('api', 'https://api.test/health');
    expect(raw.api).toEqual({ status: 'down', message: 'Unknown error' });
  });

  test('aborted request surfaces AbortError and check() throws', async () => {
    (globalThis as any).fetch = async (_url: string, init: any) => {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('Aborted')));
      });
    };
    const indicator = new HttpHealthIndicator();
    const result = await indicator.pingCheck('slow', 'https://api.test/health', { timeout: 5 });
    expect(result.slow).toEqual({ status: 'down', message: 'Aborted' });
    await expect(indicator.check('slow')).rejects.toThrow('Use pingCheck() method with URL parameter');
  });
});

describe('MemoryHealthIndicator', () => {
  test('checkHeap reports heap usage and respects thresholds', async () => {
    const indicator = new MemoryHealthIndicator();
    const up = await indicator.checkHeap('memory_heap', { heapUsedThreshold: 50 * 1024 * 1024 * 1024 });
    expect(up.memory_heap.status).toBe('up');
    expect(up.memory_heap.details?.heapUsed).toMatch(/MB$/);
    expect(up.memory_heap.details?.threshold).toMatch(/MB$/);

    const down = await indicator.checkHeap('memory_heap', { heapUsedThreshold: 1 });
    expect(down.memory_heap.status).toBe('down');
    expect(down.memory_heap.details?.threshold).toBe('0.00 MB');
  });

  test('checkRSS defaults and custom thresholds', async () => {
    const indicator = new MemoryHealthIndicator();
    const up = await indicator.checkRSS('memory_rss', { rssThreshold: 50 * 1024 * 1024 * 1024 });
    expect(up.memory_rss.status).toBe('up');
    expect(up.memory_rss.details?.rss).toMatch(/MB$/);

    const down = await indicator.checkRSS('memory_rss', { rssThreshold: 1 });
    expect(down.memory_rss.status).toBe('down');
  });

  test('check() delegates to heap check', async () => {
    const indicator = new MemoryHealthIndicator();
    const result = await indicator.check('heap');
    expect(['up', 'down']).toContain(result.heap.status);
  });
});

describe('TerminusModule wiring', () => {
  test('forRoot provides options, health service, indicators, and exports', () => {
    const dyn = TerminusModule.forRoot({ gracefulShutdownTimeout: 5000 });
    expect(dyn.global).toBe(true);
    const tokens = dyn.providers!.map((p: any) => (typeof p === 'function' ? p : p.provide));
    expect(tokens).toContain(TERMINUS_OPTIONS);
    expect(tokens).toContain(HEALTH_CHECK_SERVICE);
    expect(tokens).toContain(HealthCheckService);
    expect(tokens).toContain(MemoryHealthIndicator);
    expect(tokens).toContain(HttpHealthIndicator);
    expect(tokens).toContain(DatabaseHealthIndicator);
    expect(dyn.exports).toContain(HealthCheckService);
    expect(dyn.exports).toContain(MemoryHealthIndicator);
    expect(dyn.exports).toContain(HttpHealthIndicator);
    expect(dyn.exports).toContain(DatabaseHealthIndicator);

    const options = (dyn.providers!.find((p: any) => (p as any).provide === TERMINUS_OPTIONS) as any).useValue;
    expect(options.gracefulShutdownTimeout).toBe(5000);

    const serviceFactory = (dyn.providers!.find((p: any) => (p as any).provide === HEALTH_CHECK_SERVICE) as any).useFactory;
    expect(serviceFactory()).toBeInstanceOf(HealthCheckService);

    const indicatorFactories = [MemoryHealthIndicator, HttpHealthIndicator, DatabaseHealthIndicator].map((token) =>
      (dyn.providers!.find((p: any) => (p as any).provide === token) as any).useFactory
    );
    expect(indicatorFactories[0]()).toBeInstanceOf(MemoryHealthIndicator);
    expect(indicatorFactories[1]()).toBeInstanceOf(HttpHealthIndicator);
    expect(indicatorFactories[2]()).toBeInstanceOf(DatabaseHealthIndicator);
  });

  test('forRoot defaults to empty options', () => {
    const dyn = TerminusModule.forRoot();
    const options = (dyn.providers!.find((p: any) => (p as any).provide === TERMINUS_OPTIONS) as any).useValue;
    expect(options).toEqual({});
  });

  test('forRootAsync resolves options through async factory', async () => {
    const dyn = TerminusModule.forRootAsync({
      inject: ['CONFIG'],
      useFactory: async (config: any) => ({ gracefulShutdownTimeout: config.timeout }),
    });
    expect(dyn.global).toBe(true);
    const optionsProvider = dyn.providers!.find((p: any) => (p as any).provide === TERMINUS_OPTIONS) as any;
    expect(optionsProvider.inject).toEqual(['CONFIG']);
    const options = await optionsProvider.useFactory({ timeout: 1234 });
    expect(options).toEqual({ gracefulShutdownTimeout: 1234 });

    const serviceFactory = (dyn.providers!.find((p: any) => (p as any).provide === HEALTH_CHECK_SERVICE) as any).useFactory;
    expect(serviceFactory()).toBeInstanceOf(HealthCheckService);
    for (const token of [MemoryHealthIndicator, HttpHealthIndicator, DatabaseHealthIndicator]) {
      const factory = (dyn.providers!.find((p: any) => (p as any).provide === token) as any).useFactory;
      expect(factory()).toBeInstanceOf(token);
    }
  });

  test('forRootAsync defaults inject to empty array', () => {
    const dyn = TerminusModule.forRootAsync({ useFactory: () => ({}) });
    const optionsProvider = dyn.providers!.find((p: any) => (p as any).provide === TERMINUS_OPTIONS) as any;
    expect(optionsProvider.inject).toEqual([]);
  });
});
