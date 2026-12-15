import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAppServer, type AppServer } from '../src/server/http';
import type { AuthStore } from '../src/server/auth';
import type { AtlasEvent, ClientConfig, SnapshotMessage } from '../src/shared/types';
import type { PublicAggregateStats } from '../src/server/aggregate';

let dir: string;
let app: AppServer | undefined;

const clientConfig: ClientConfig = {
  mode: 'live',
  home: { lat: 52, lon: 21, label: 'Home "sweet" <home>' },
  windowMinutes: 15,
  privacyForced: false,
  version: 'test',
};

const sample: AtlasEvent = { id: '1', t: 1, instance: 'a', client: 'tv', domain: 'example.com', qtype: 'A', cls: 'blocked' };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'atlas-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<meta name="atlas-config" content="__ATLAS_CONFIG__"><script src="./assets/app-abc.js"></script>');
  writeFileSync(join(dir, 'assets', 'app-abc.js'), 'console.log("atlas");'.repeat(50));
  writeFileSync(join(dir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(options: { demo?: boolean; maxStreamClients?: number; role?: 'admin' | 'user'; events?: AtlasEvent[]; publicTopDevices?: () => Promise<Record<string, number>>; publicAggregateStats?: () => PublicAggregateStats; aggregateTopDevices?: () => Promise<Array<{ instance: string; id: string; count: number }>>; adminClientCatalog?: () => Promise<Array<{ instance: string; name: string; id: string }>>; allowed?: Array<{ subjectId: string; instance: string; clientId: string }> } = {}): Promise<string> {
  const snapshot = (): SnapshotMessage => ({ now: 123, events: options.events ?? [sample], status: { instances: [], geoip: true } });
  app = createAppServer({
    staticDir: dir,
    clientConfig: options.demo ? { ...clientConfig, mode: 'demo' } : clientConfig,
    stream: options.demo ? undefined : { snapshot },
    publicTopDevices: options.publicTopDevices,
    publicAggregateStats: options.publicAggregateStats,
    aggregateTopDevices: options.aggregateTopDevices,
    adminClientCatalog: options.adminClientCatalog,
    health: () => ({ status: 'ok', instances: [{ name: 'dnscore1' }, { name: 'dnscore2' }] }),
    maxStreamClients: options.maxStreamClients,
    auth: { getSession: (token: string | undefined) => token === 'test' ? { telegramId: '12345', role: options.role ?? 'admin', expiresAt: Date.now() + 60_000 } : null, pruneExpired: () => {}, allowedClients: () => options.allowed ?? [], listUsers: () => [{ telegramId: '12345', role: 'admin', active: true }], listAcl: () => [], listMappings: () => [], listAudit: () => [], addUser: () => {}, setUserRole: () => {}, removeUser: () => {}, setGrant: () => {}, setClientMapping: () => {}, audit: () => {} } as unknown as AuthStore,
  });
  await new Promise<void>((resolve) => app!.server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

/** Reads an event stream until `frames` complete frames have arrived. */
function readStream(url: string, frames: number, onOpen?: () => void): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { Cookie: 'atlas_session=test' } }, (res) => {
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        const first = buffer === '';
        buffer += chunk;
        const parts = buffer.split('\n\n').filter(Boolean);
        if (first) onOpen?.();
        if (buffer.endsWith('\n\n') && parts.length >= frames) {
          req.destroy();
          resolve(parts);
        }
      });
    });
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
    });
  });
}

describe('http server', () => {
  it('serves AdGuard aggregate Top Devices and applies exact ClientID ACLs', async () => {
    const aggregateTopDevices = async () => [
      { instance: 'dnscore1', id: 'phone-id', count: 1200 },
      { instance: 'dnscore1', id: 'laptop-id', count: 900 },
      { instance: 'dnscore2', id: 'phone-id', count: 700 },
    ];
    const base = await start({
      role: 'user',
      aggregateTopDevices,
      allowed: [{ subjectId: '12345', instance: 'dnscore1', clientId: 'phone-id' }],
    });
    const response = await fetch(base + '/api/stats/top-devices', { headers: { Cookie: 'atlas_session=test' } });
    expect(response.status).toBe(200);
    const payload = await response.json() as { devices: Array<{ instance?: string; id: string; count: number }> };
    expect(payload.devices).toEqual([{ id: 'phone-id', count: 1200 }]);
  });

  it('requires an authenticated session for aggregate Top Devices', async () => {
    const base = await start({ aggregateTopDevices: async () => [] });
    expect((await fetch(base + '/api/stats/top-devices')).status).toBe(401);
  });

  it('answers /healthz', async () => {
    const base = await start();
    const res = await fetch(base + '/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('serves the page with the configuration injected and safely escaped', async () => {
    const base = await start();
    const res = await fetch(base + '/');
    const html = await res.text();
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(html).not.toContain('__ATLAS_CONFIG__');
    expect(html).toContain('&quot;mode&quot;:&quot;live&quot;');
    expect(html).not.toContain('<home>');
    const content = /content="([^"]*)"/.exec(html)![1]!;
    const decoded = content.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    expect(JSON.parse(decoded)).toEqual(clientConfig);
  });

  it('sends a strict Content-Security-Policy on every answer (section 7)', async () => {
    const base = await start();
    for (const path of ['/', '/assets/app-abc.js', '/healthz', '/nope']) {
      const res = await fetch(base + path);
      const csp = res.headers.get('content-security-policy')!;
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toMatch(/https?:|\*|unsafe/);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    }
  });

  it('caches hashed assets for good and compresses text', async () => {
    const base = await start();
    const res = await fetch(base + '/assets/app-abc.js', { headers: { 'Accept-Encoding': 'gzip' } });
    expect(res.headers.get('cache-control')).toContain('immutable');
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(await res.text()).toContain('console.log("atlas");');
  });

  it('is read-only: no other methods, no paths outside the bundle', async () => {
    const base = await start();
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      expect((await fetch(base + '/', { method })).status).toBe(405);
    }
    for (const path of ['/../package.json', '/%2e%2e/%2e%2e/etc/passwd', '/assets/../../etc/passwd', '/assets']) {
      const status = await new Promise<number>((resolve, reject) => {
        http.get(base + path, (res) => resolve(res.statusCode ?? 0)).on('error', reject);
      });
      expect(status).toBe(404);
    }
  });

  it('serves public counters as aggregate-only data without client or backend identity', async () => {
    const publicAggregateStats: PublicAggregateStats = {
      total: 42, perMinute: 3,
      byClass: { allowed: 30, blocked: 10, local: 1, noanswer: 1 },
      blockedShare: 10 / 42,
      buckets: Array.from({ length: 60 }, () => [0, 0, 0] as [number, number, number]),
      topCountries: [{ key: 'VN', label: 'Vietnam', count: 20, blocked: 4, cc: 'VN' }],
      topDomains: [{ key: 'example.com', label: 'example.com', count: 12, blocked: 2 }],
      countries: 1,
    };
    const base = await start({ publicAggregateStats: () => publicAggregateStats });
    const response = await fetch(base + '/api/public/stats');
    expect(response.status).toBe(200);
    const payload = await response.json() as PublicAggregateStats;
    expect(payload.total).toBe(42);
    expect(payload.topDomains[0]?.label).toBe('example.com');
    expect(JSON.stringify(payload)).not.toMatch(/clientId|dnscore|instance|clientAddress/);
  });

  it('exposes only the four public aggregate device counters', async () => {
    const base = await start({ publicTopDevices: async () => ({ pdns: 12, 'pdns-non': 3, 'pdns-yt': 4, 'pdns-child': 5, private: 999 }) });
    const response = await fetch(base + '/api/public/top-devices');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      devices: [
        { id: 'pdns', count: 12 }, { id: 'pdns-non', count: 3 },
        { id: 'pdns-yt', count: 4 }, { id: 'pdns-child', count: 5 },
      ],
    });
  });

  it('does not expose instance inventory to regular users through SSE status', async () => {
    const base = await start({ role: 'user' });
    const frames = await readStream(base + '/api/events', 2, () => {
      app!.broadcast('status', { instances: [{ name: 'dnscore1', state: 'ok' }, { name: 'dnscore2', state: 'ok' }], geoip: true });
    });
    const statusFrame = frames.find((frame) => frame.includes('event: status'))!;
    const payload = JSON.parse(statusFrame.split('data: ')[1]!);
    expect(payload.instances).toEqual([]);
  });

  it('exposes system overview and resolver client catalog to Admin only', async () => {
    const base = await start({
      adminClientCatalog: async () => [{ instance: 'dnscore1', name: 'Phone', id: 'phone-id' }],
    });
    const overview = await fetch(base + '/api/admin/overview', { headers: { Cookie: 'atlas_session=test' } });
    expect(overview.status).toBe(200);
    const summary = await overview.json() as { users: { active: number }; actorTelegramId: string; core: { instances?: unknown[] } };
    expect(summary.users.active).toBe(1);
    expect(summary.actorTelegramId).toBe('12345');
    expect(summary.core.instances).toHaveLength(2);

    const catalog = await fetch(base + '/api/admin/available-clients', { headers: { Cookie: 'atlas_session=test' } });
    expect(await catalog.json()).toEqual({ clients: [{ instance: 'dnscore1', name: 'Phone', id: 'phone-id' }] });

    const userBase = await start({ role: 'user' });
    expect((await fetch(userBase + '/api/admin/overview', { headers: { Cookie: 'atlas_session=test' } })).status).toBe(403);
    expect((await fetch(userBase + '/api/admin/available-clients', { headers: { Cookie: 'atlas_session=test' } })).status).toBe(403);
  });

  it('protects every admin management endpoint from regular users', async () => {
    const base = await start({ role: 'user' });
    for (const path of [
      '/api/admin/users', '/api/admin/acl', '/api/admin/clients', '/api/admin/audit',
      '/api/admin/live-feed', '/api/admin/overview', '/api/admin/available-clients',
    ]) {
      expect((await fetch(base + path, { headers: { Cookie: 'atlas_session=test' } })).status).toBe(403);
    }
    expect((await fetch(base + '/api/admin/users/role', {
      method: 'POST', headers: { Cookie: 'atlas_session=test', 'content-type': 'application/json' },
      body: JSON.stringify({ telegramId: '22222', role: 'admin' }),
    })).status).toBe(403);
  });

  it('accepts Admin role edits through the protected management endpoint', async () => {
    const base = await start();
    const response = await fetch(base + '/api/admin/users/role', {
      method: 'POST', headers: { Cookie: 'atlas_session=test', 'content-type': 'application/json' },
      body: JSON.stringify({ telegramId: '22222', role: 'admin' }),
    });
    expect(response.status).toBe(200);
  });

  it('returns only the authenticated user Client IDs, while Admin gets the configured catalog', async () => {
    const catalog = [{ instance: 'dnscore1', name: 'Phone', id: 'phone-id' }, { instance: 'dnscore2', name: 'Laptop', id: 'laptop-id' }];
    const adminBase = await start({ adminClientCatalog: async () => catalog });
    const adminResponse = await fetch(adminBase + '/api/auth/client-ids', { headers: { Cookie: 'atlas_session=test' } });
    expect(adminResponse.status).toBe(200);
    expect(await adminResponse.json()).toEqual({ clients: ['laptop-id', 'phone-id'] });

    const userBase = await start({ role: 'user', allowed: [
      { subjectId: '12345', instance: 'dnscore1', clientId: 'phone-id' },
      { subjectId: '12345', instance: 'dnscore2', clientId: 'private-id' },
    ] });
    const userResponse = await fetch(userBase + '/api/auth/client-ids', { headers: { Cookie: 'atlas_session=test' } });
    expect(userResponse.status).toBe(200);
    expect(await userResponse.json()).toEqual({ clients: ['phone-id', 'private-id'] });
    expect((await fetch(userBase + '/api/auth/client-ids')).status).toBe(401);
  });

  it('requires OTP authentication before opening the event stream', async () => {
    const base = await start();
    expect((await fetch(base + '/api/events')).status).toBe(401);
  });

  it('only streams exact ACL Client IDs to regular users; public IDs are not an implicit log grant', async () => {
    const publicDevice: AtlasEvent = { ...sample, id: 'public', client: 'Shared display name', clientId: 'pdns' };
    const privateDevice: AtlasEvent = { ...sample, id: 'private', client: 'Shared display name', clientId: 'private-phone' };
    const base = await start({
      role: 'user',
      events: [sample, publicDevice, privateDevice],
      allowed: [{ subjectId: '12345', instance: 'a', clientId: 'private-phone' }],
    });
    const frames = await readStream(base + '/api/events', 1);
    const payload = JSON.parse(frames[0]!.split('data: ')[1]!) as SnapshotMessage;
    expect(payload.events).toEqual([{ ...privateDevice, instance: '' }].map(({ clientAddress: _address, ...event }) => event));
  });

  it('streams the current window first, then live events (F21)', async () => {
    const base = await start();
    const live: AtlasEvent = { ...sample, id: '2', cls: 'allowed' };
    const frames = await readStream(base + '/api/events', 3, () => {
      app!.broadcast('events', [live]);
      app!.broadcast('status', { instances: [{ name: 'a', state: 'error', message: 'down' }], geoip: true });
    });
    expect(frames[0]).toContain('event: snapshot');
    expect(JSON.parse(frames[0]!.split('data: ')[1]!)).toEqual({ now: 123, events: [sample], status: { instances: [], geoip: true } });
    expect(frames[1]).toBe(`event: events\ndata: ${JSON.stringify([live])}`);
    expect(frames[2]).toContain('event: status');
  });

  it('pauses only event delivery when Live Feed is OFF and resumes on the same SSE connection', async () => {
    const base = await start();
    let received = '';
    const req = http.get(base + '/api/events', { headers: { Cookie: 'atlas_session=test' } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { received += chunk; });
    });
    req.on('error', () => {});
    await new Promise<void>((resolve) => {
      const check = () => received.includes('event: snapshot') ? resolve() : setTimeout(check, 5);
      check();
    });
    expect(app!.clientCount()).toBe(1);

    const toggle = async (enabled: boolean) => fetch(base + '/api/admin/live-feed', {
      method: 'POST', headers: { Cookie: 'atlas_session=test', 'content-type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    expect((await toggle(false)).status).toBe(200);
    expect(app!.clientCount()).toBe(1);
    const pausedEvent: AtlasEvent = { ...sample, id: 'paused-event' };
    app!.broadcast('events', [pausedEvent]);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(received).not.toContain('paused-event');

    expect((await toggle(true)).status).toBe(200);
    const resumedEvent: AtlasEvent = { ...sample, id: 'resumed-event' };
    const resumed = new Promise<void>((resolve) => {
      const check = () => received.includes('resumed-event') ? resolve() : setTimeout(check, 5);
      check();
    });
    app!.broadcast('events', [resumedEvent]);
    await resumed;
    expect(received).toContain('resumed-event');
    expect(app!.clientCount()).toBe(1);
    req.destroy();
  });

  it('limits the number of open streams', async () => {
    const base = await start({ maxStreamClients: 1 });
    await new Promise<void>((resolve) => {
      void readStream(base + '/api/events', 99, resolve);
    });
    expect(app!.clientCount()).toBe(1);
    expect((await fetch(base + '/api/events', { headers: { Cookie: 'atlas_session=test' } })).status).toBe(503);
  });

  it('has no event stream at all in demo mode (F27)', async () => {
    const base = await start({ demo: true });
    expect((await fetch(base + '/api/events')).status).toBe(404);
    expect(await (await fetch(base + '/')).text()).toContain('&quot;mode&quot;:&quot;demo&quot;');
  });
});
