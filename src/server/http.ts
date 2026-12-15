import { readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { extname, join, posix } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { ClientConfig, SnapshotMessage, AtlasEvent } from '../shared/types';
import type { AuthStore, AuthSession } from './auth';
import type { TelegramBot } from './telegram';
import type { PublicAggregateStats, PublicMapDestination } from './aggregate';

export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
  "font-src 'self'", "connect-src 'self'", "manifest-src 'self'", "base-uri 'none'",
  "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY, 'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'X-Robots-Tag': 'noindex, nofollow',
};
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt', '.webmanifest']);
interface Asset { body: Buffer; gzip?: Buffer; type: string; cache: string }
export const CONFIG_PLACEHOLDER = '__ATLAS_CONFIG__';

export function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function loadAssets(dir: string, config: ClientConfig): Map<string, Asset> {
  const assets = new Map<string, Asset>();
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dir, rel))) {
      const relPath = posix.join(rel, name), full = join(dir, relPath);
      if (statSync(full).isDirectory()) { walk(relPath); continue; }
      const ext = extname(name).toLowerCase();
      let body = readFileSync(full);
      if (relPath === 'index.html') body = Buffer.from(body.toString('utf8').replace(CONFIG_PLACEHOLDER, escapeAttribute(JSON.stringify(config))), 'utf8');
      assets.set('/' + relPath, { body, gzip: COMPRESSIBLE.has(ext) ? gzipSync(body, { level: 9 }) : undefined,
        type: TYPES[ext] ?? 'application/octet-stream', cache: relPath.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' });
    }
  };
  walk('');
  return assets;
}

export interface Stream { snapshot: () => SnapshotMessage }
export interface AppServerOptions {
  staticDir: string;
  clientConfig: ClientConfig;
  stream?: Stream;
  health: () => Record<string, unknown>;
  auth?: AuthStore;
  telegram?: TelegramBot;
  publicTopDevices?: () => Promise<Record<string, number>>;
  publicAggregateStats?: () => PublicAggregateStats;
  publicMapDestinations?: () => PublicMapDestination[];
  aggregateTopDevices?: () => Promise<Array<{ instance: string; id: string; count: number }>>;
  adminClientCatalog?: () => Promise<Array<{ instance: string; name: string; id: string }>>;
  onAuthorizedStreamsChanged?: (count: number) => void;
  maxStreamClients?: number;
  trustProxyHeaders?: boolean;
}
export interface AppServer {
  server: http.Server;
  broadcast: (event: 'events' | 'status', data: unknown) => void;
  clientCount: () => number;
  close: () => Promise<void>;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore */ } }
  }
  return out;
}
function readBody(req: http.IncomingMessage, max = 8192): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '', size = 0;
    req.on('data', (chunk: Buffer) => { size += chunk.length; if (size > max) { reject(new Error('Body too large')); req.destroy(); } else body += chunk.toString('utf8'); });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}
function filterEvents(events: AtlasEvent[], session: AuthSession, auth: AuthStore): AtlasEvent[] {
  const allowed = session.role === 'admin' ? null : auth.allowedClients(session);
  return events.filter((event) => session.role === 'admin' || allowed!.some((grant) =>
    grant.instance === event.instance && (
      (event.clientId !== undefined && event.clientId !== '' && grant.clientId === event.clientId) ||
      ((!event.clientId || event.clientId === '') && grant.clientId === event.clientAddress)
    ),
  )).map((event) => {
    const visible = { ...event };
    // Authorized viewers may group by the exact ClientID; source IP stays server-side.
    delete visible.clientAddress;
    if (session.role !== 'admin') visible.instance = '';
    return visible;
  });
}

/** Non-admin sessions must not receive a count or subset of configured instances. */
function filterStatus(data: unknown, session: AuthSession): unknown {
  if (session.role === 'admin' || !data || typeof data !== 'object' || !('instances' in data)) return data;
  return { ...data, instances: [] };
}

export function createAppServer(options: AppServerOptions): AppServer {
  const assets = loadAssets(options.staticDir, options.clientConfig);
  const clients = new Map<http.ServerResponse, { token: string; session: AuthSession }>();
  const maxClients = options.maxStreamClients ?? 64;
  const failedOtp = new Map<string, { count: number; resetAt: number }>();
  const publicIds = ['pdns', 'pdns-non', 'pdns-yt', 'pdns-child'] as const;
  let publicStatsCache: { at: number; counts: Record<string, number> } | null = null;
  let publicStatsFlight: Promise<Record<string, number>> | null = null;
  let publicStatsErrorUntil = 0;
  let aggregateStatsCache: { at: number; devices: Array<{ instance: string; id: string; count: number }> } | null = null;
  let aggregateStatsFlight: Promise<Array<{ instance: string; id: string; count: number }>> | null = null;
  let publicAggregateCache: { at: number; stats: PublicAggregateStats } | null = null;
  let publicMapCache: { at: number; destinations: PublicMapDestination[] } | null = null;
  let liveFeedEnabled = true;
  const notifyCount = () => options.onAuthorizedStreamsChanged?.(clients.size);
  const send = (res: http.ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8', extra: Record<string,string> = {}) => {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
    res.end(body);
  };
  const cookie = (req: http.IncomingMessage, token: string, maxAge?: number) => {
    const secure = options.trustProxyHeaders === true && req.headers['x-forwarded-proto'] === 'https';
    // Omit Max-Age/Expires for login: this is a browser-session cookie and is
    // discarded when the browser session ends. Logout explicitly expires it.
    return `atlas_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${maxAge === undefined ? '' : `; Max-Age=${maxAge}`}${secure ? '; Secure' : ''}`;
  };
  const sessionFor = (req: http.IncomingMessage) => {
    const token = parseCookies(req.headers.cookie).atlas_session;
    const session = options.auth?.getSession(token);
    return token && session ? { token, session } : null;
  };
  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.headers.origin && req.headers.host) {
      try { if (new URL(req.headers.origin).host !== req.headers.host) { send(res, 403, 'Origin rejected'); return; } }
      catch { send(res, 403, 'Origin rejected'); return; }
    }
    let path: string;
    try { path = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname); }
    catch { send(res, 400, 'Bad request'); return; }

    if (path === '/api/stats/top-devices' && req.method === 'GET') {
      const auth = sessionFor(req);
      if (!auth || !options.auth) { send(res, 401, 'OTP authentication required'); return; }
      if (!options.aggregateTopDevices) { send(res, 503, 'Aggregate statistics unavailable'); return; }
      try {
        if (!aggregateStatsCache || Date.now() - aggregateStatsCache.at >= 30_000) {
          if (!aggregateStatsFlight) aggregateStatsFlight = options.aggregateTopDevices().finally(() => { aggregateStatsFlight = null; });
          aggregateStatsCache = { at: Date.now(), devices: await aggregateStatsFlight };
        }
        const allowed = auth.session.role === 'admin' ? null : options.auth.allowedClients(auth.session);
        const scoped = aggregateStatsCache.devices
          .filter((device) => auth.session.role === 'admin' || allowed!.some((grant) => grant.instance === device.instance && grant.clientId === device.id))
          .map((device) => ({ ...device, count: Math.max(0, Math.floor(Number(device.count) || 0)) }));
        const devices = auth.session.role === 'admin'
          ? scoped.sort((a, b) => b.count - a.count)
          : Array.from(scoped.reduce((grouped, device) => {
              grouped.set(device.id, (grouped.get(device.id) ?? 0) + device.count);
              return grouped;
            }, new Map<string, number>()), ([id, count]) => ({ id, count }))
              .sort((a, b) => b.count - a.count);
        send(res, 200, JSON.stringify({ devices }), 'application/json; charset=utf-8');
      } catch {
        send(res, 503, 'Aggregate statistics unavailable');
      }
      return;
    }
    if (path === '/api/public/stats' && req.method === 'GET') {
      if (!options.publicAggregateStats) { send(res, 503, 'Aggregate statistics unavailable'); return; }
      try {
        // Cache briefly so multiple public viewers do not repeatedly aggregate the full event window.
        if (!publicAggregateCache || Date.now() - publicAggregateCache.at >= 2_000) {
          publicAggregateCache = { at: Date.now(), stats: options.publicAggregateStats() };
        }
        // This endpoint returns aggregate counters only: no raw events, Client IDs, or instance metadata.
        send(res, 200, JSON.stringify(publicAggregateCache.stats), 'application/json; charset=utf-8');
      } catch {
        send(res, 503, 'Aggregate statistics unavailable');
      }
      return;
    }
    if (path === '/api/public/map' && req.method === 'GET') {
      if (!options.publicMapDestinations) { send(res, 503, 'Map data unavailable'); return; }
      try {
        if (!publicMapCache || Date.now() - publicMapCache.at >= 2_000) {
          publicMapCache = { at: Date.now(), destinations: options.publicMapDestinations() };
        }
        // Destination-only GeoIP aggregates; never expose query or client records.
        send(res, 200, JSON.stringify({ destinations: publicMapCache.destinations }), 'application/json; charset=utf-8');
      } catch {
        send(res, 503, 'Map data unavailable');
      }
      return;
    }
    if (path === '/api/public/top-devices' && req.method === 'GET') {
      if (!options.publicTopDevices || Date.now() < publicStatsErrorUntil) { send(res, 503, 'Aggregate statistics unavailable'); return; }
      try {
        if (!publicStatsCache || Date.now() - publicStatsCache.at >= 30_000) {
          if (!publicStatsFlight) {
            publicStatsFlight = options.publicTopDevices().finally(() => { publicStatsFlight = null; });
          }
          const counts = await publicStatsFlight;
          publicStatsErrorUntil = 0;
          publicStatsCache = { at: Date.now(), counts };
        }
        const devices = publicIds.map((id) => ({ id, count: Math.max(0, Math.floor(Number(publicStatsCache?.counts[id]) || 0)) }));
        send(res, 200, JSON.stringify({ devices }), 'application/json; charset=utf-8');
      } catch {
        publicStatsErrorUntil = Date.now() + 15_000;
        send(res, 503, 'Aggregate statistics unavailable');
      }
      return;
    }
    if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      const health = options.health();
      if (health && typeof health === 'object') delete (health as Record<string, unknown>).instances;
      send(res, 200, JSON.stringify(health), 'application/json; charset=utf-8'); return;
    }
    if (path === '/telegram/webhook' && req.method === 'POST' && options.telegram) {
      try { const result = await options.telegram.handle(req, await readBody(req)); send(res, result.status, result.body); }
      catch { send(res, 502, 'Telegram delivery failed'); }
      return;
    }
    if (path === '/api/auth/verify' && req.method === 'POST' && options.auth) {
      if (req.headers.origin && req.headers.host && new URL(req.headers.origin).host !== req.headers.host) { send(res, 403, 'Origin rejected'); return; }
      try {
        const forwardedIp = options.trustProxyHeaders === true ? req.headers['x-real-ip'] : undefined;
        const ip = (typeof forwardedIp === 'string' && forwardedIp.length <= 64 ? forwardedIp : req.socket.remoteAddress) ?? 'unknown';
        const now = Date.now();
        const limit = failedOtp.get(ip);
        if (limit && limit.resetAt > now && limit.count >= 5) { send(res, 429, 'Too many attempts'); return; }
        const body = JSON.parse(await readBody(req)) as { code?: unknown };
        const result = options.auth.verifyOtp(typeof body.code === 'string' ? body.code : '');
        if (!result) {
          const current = limit && limit.resetAt > now ? limit : { count: 0, resetAt: now + 15 * 60_000 };
          current.count++;
          failedOtp.set(ip, current);
          send(res, current.count >= 5 ? 429 : 401, 'Invalid or expired code'); return;
        }
        failedOtp.delete(ip);
        send(res, 200, JSON.stringify({ telegramId: result.session.telegramId, role: result.session.role, expiresAt: result.session.expiresAt }),
          'application/json; charset=utf-8', { 'Set-Cookie': cookie(req, result.token) });
      } catch { send(res, 400, 'Bad request'); }
      return;
    }
    if (path === '/api/auth/client-ids' && req.method === 'GET' && options.auth) {
      const auth = sessionFor(req);
      if (!auth) { send(res, 401, 'Unauthorized'); return; }
      try {
        const ids = auth.session.role === 'admin'
          ? (options.adminClientCatalog ? (await options.adminClientCatalog()).map((client) => client.id) : [])
          : options.auth.allowedClients(auth.session).map((grant) => grant.clientId);
        send(res, 200, JSON.stringify({ clients: [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))].sort() }), 'application/json; charset=utf-8');
      } catch { send(res, 503, 'Client ID catalog unavailable'); }
      return;
    }
    if (path === '/api/auth/me' && req.method === 'GET' && options.auth) {
      const auth = sessionFor(req);
      if (!auth) { send(res, 401, 'Unauthorized'); return; }
      send(res, 200, JSON.stringify({ telegramId: auth.session.telegramId, role: auth.session.role, expiresAt: auth.session.expiresAt }), 'application/json; charset=utf-8');
      return;
    }
    if (path === '/api/auth/logout' && req.method === 'POST' && options.auth) {
      const auth = sessionFor(req);
      if (auth) options.auth.revokeSession(auth.token);
      for (const [stream, info] of clients) if (auth && info.token === auth.token) { stream.end(); clients.delete(stream); }
      notifyCount();
      send(res, 200, '{"ok":true}', 'application/json; charset=utf-8', { 'Set-Cookie': cookie(req, '', 0) });
      return;
    }

    if (path.startsWith('/api/admin/') && options.auth) {
      const auth = sessionFor(req);
      if (!auth || auth.session.role !== 'admin') { send(res, 403, 'Admin OTP session required'); return; }
      try {
        if (path === '/api/admin/available-clients' && req.method === 'GET') {
          if (!options.adminClientCatalog) { send(res, 503, 'Client catalog unavailable'); return; }
          const clients = await options.adminClientCatalog();
          send(res, 200, JSON.stringify({ clients }), 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/overview' && req.method === 'GET') {
          const users = options.auth.listUsers();
          const acl = options.auth.listAcl();
          const mappings = options.auth.listMappings();
          const overview = {
            users: { total: users.length, active: users.filter((u) => u.active).length, disabled: users.filter((u) => !u.active).length,
              admins: users.filter((u) => u.active && u.role === 'admin').length },
            aclGrants: acl.length,
            clientMappings: mappings.length,
            liveFeedEnabled,
            actorTelegramId: auth.session.telegramId,
            core: options.health(),
          };
          send(res, 200, JSON.stringify(overview), 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/live-feed' && req.method === 'GET') {
          send(res, 200, JSON.stringify({ enabled: liveFeedEnabled }), 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/live-feed' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
          if (typeof body.enabled !== 'boolean') { send(res, 400, 'Invalid feed state'); return; }
          liveFeedEnabled = body.enabled;
          options.auth.audit(auth.session.telegramId, liveFeedEnabled ? 'live_feed.enable' : 'live_feed.disable', null);
          // Do not close SSE connections: OFF pauses event delivery only.
          // Existing clients remain connected and resume without a page reload.
          send(res, 200, JSON.stringify({ enabled: liveFeedEnabled }), 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/users' && req.method === 'GET') {
          send(res, 200, JSON.stringify(options.auth.listUsers()), 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/users' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req)) as { telegramId?: string; role?: 'admin' | 'user' };
          if (typeof body.telegramId !== 'string' || !['admin', 'user'].includes(body.role ?? 'user')) { send(res, 400, 'Invalid user'); return; }
          options.auth.addUser(body.telegramId, body.role ?? 'user', auth.session.telegramId);
          send(res, 201, '{"ok":true}', 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/users/role' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req)) as { telegramId?: string; role?: 'admin' | 'user' };
          if (typeof body.telegramId !== 'string' || !['admin', 'user'].includes(body.role ?? '')) { send(res, 400, 'Invalid user role'); return; }
          options.auth.setUserRole(body.telegramId, body.role!, auth.session.telegramId);
          send(res, 200, '{"ok":true}', 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/users/disable' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req)) as { telegramId?: string };
          if (typeof body.telegramId !== 'string') { send(res, 400, 'Invalid Telegram ID'); return; }
          options.auth.removeUser(body.telegramId, auth.session.telegramId);
          send(res, 200, '{"ok":true}', 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/acl' && req.method === 'GET') {
          send(res, 200, JSON.stringify(options.auth.listAcl()), 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/acl' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req)) as { viewerId?: string; subjectId?: string; allowed?: boolean };
          if (typeof body.viewerId !== 'string' || typeof body.subjectId !== 'string' || typeof body.allowed !== 'boolean') { send(res, 400, 'Invalid ACL grant'); return; }
          options.auth.setGrant(body.viewerId, body.subjectId, body.allowed, auth.session.telegramId);
          send(res, 200, '{"ok":true}', 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/clients' && req.method === 'GET') {
          send(res, 200, JSON.stringify(options.auth.listMappings()), 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/clients' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req)) as { subjectId?: string; instance?: string; clientId?: string; allowed?: boolean };
          if (typeof body.subjectId !== 'string' || typeof body.instance !== 'string' || typeof body.clientId !== 'string' || typeof body.allowed !== 'boolean') { send(res, 400, 'Invalid client mapping'); return; }
          options.auth.setClientMapping(body.subjectId, body.instance, body.clientId, body.allowed, auth.session.telegramId);
          send(res, 200, '{"ok":true}', 'application/json; charset=utf-8'); return;
        }
        if (path === '/api/admin/audit' && req.method === 'GET') {
          send(res, 200, JSON.stringify(options.auth.listAudit()), 'application/json; charset=utf-8'); return;
        }
      } catch (error) {
        send(res, 400, error instanceof Error ? error.message : 'Invalid request'); return;
      }
      send(res, 404, 'Not found'); return;
    }

    if (path === '/api/events') {
      if (req.method !== 'GET' || !options.stream || !options.auth) { send(res, 404, 'Not found'); return; }
      const auth = sessionFor(req);
      if (!auth) { send(res, 401, 'OTP authentication required'); return; }
      if (clients.size >= maxClients) { send(res, 503, 'Too many open streams'); return; }
      const snapshot = options.stream.snapshot();
      // Keep SSE connections alive while Live Feed is OFF. This preserves the
      // core connection state and lets event delivery resume immediately on ON.
      const safeSnapshot = { ...snapshot, events: liveFeedEnabled ? filterEvents(snapshot.events, auth.session, options.auth) : [], status: filterStatus(snapshot.status, auth.session) as SnapshotMessage['status'] };
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
      res.write(`retry: 3000\nevent: snapshot\ndata: ${JSON.stringify(safeSnapshot)}\n\n`);
      clients.set(res, auth); notifyCount();
      res.on('close', () => { clients.delete(res); notifyCount(); });
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, 'Method not allowed', 'text/plain; charset=utf-8', { Allow: 'GET, HEAD' }); return; }
    const asset = assets.get(path === '/' ? '/index.html' : path);
    if (!asset) { send(res, 404, 'Not found'); return; }
    const gzip = asset.gzip && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    const body = gzip ? asset.gzip! : asset.body;
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': asset.type, 'Content-Length': body.length,
      'Cache-Control': asset.cache, ...(asset.gzip ? { Vary: 'Accept-Encoding' } : {}), ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) });
    res.end(req.method === 'HEAD' ? undefined : body);
  });

  let cleanupTick = 0;
  const heartbeat = setInterval(() => {
    for (const [res, info] of clients) {
      const session = options.auth?.getSession(info.token);
      if (!session || session.expiresAt !== info.session.expiresAt) {
        res.write('event: auth-expired\ndata: {}\n\n'); res.end(); clients.delete(res); continue;
      }
      res.write(': ping\n\n');
    }
    notifyCount();
    // Sweep expired sessions and one-time codes even when no browser is connected.
    if (++cleanupTick >= 60) { options.auth?.pruneExpired(); cleanupTick = 0; }
    for (const [ip, item] of failedOtp) if (item.resetAt <= Date.now()) failedOtp.delete(ip);
  }, 1000);
  heartbeat.unref();

  return {
    server,
    broadcast(event, data) {
      if (event === 'events') {
        if (!liveFeedEnabled) return;
        for (const [res, info] of clients) {
          const session = options.auth?.getSession(info.token);
          if (!session) { res.end(); clients.delete(res); continue; }
          const filtered = filterEvents(data as AtlasEvent[], session, options.auth!);
          if (filtered.length) res.write(`event: events\ndata: ${JSON.stringify(filtered)}\n\n`);
        }
      } else {
        for (const [res, info] of clients) {
          const session = options.auth?.getSession(info.token);
          if (session) res.write(`event: status\ndata: ${JSON.stringify(filterStatus(data, session))}\n\n`);
          else { res.end(); clients.delete(res); }
        }
      }
      notifyCount();
    },
    clientCount: () => clients.size,
    close() {
      clearInterval(heartbeat);
      for (const res of clients.keys()) res.end();
      clients.clear(); notifyCount();
      return new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    },
  };
}
