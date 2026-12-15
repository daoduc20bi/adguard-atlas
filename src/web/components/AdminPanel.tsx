import { useCallback, useEffect, useState, type FormEvent } from 'react';

type User = { telegramId: string; role: 'admin' | 'user'; active: boolean };
type Grant = { viewerId: string; subjectId: string };
type Mapping = { subjectId: string; instance: string; clientId: string };
type CatalogClient = { instance: string; name: string; id: string };
type Audit = { actorId: string | null; action: string; target: string | null; createdAt: number };
type Overview = { users: { total: number; active: number; disabled: number; admins: number }; aclGrants: number; clientMappings: number; liveFeedEnabled: boolean; actorTelegramId: string; core: { status?: string; version?: string; uptimeSeconds?: number; geoip?: boolean; instances?: Array<{ name: string; state: string; message?: string }> } };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, credentials: 'same-origin', cache: 'no-store',
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } });
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

/** Small admin console. All authorization and validation remain server-side. */
export function AdminPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [users, setUsers] = useState<User[]>([]);
  const [grants, setGrants] = useState<Grant[]>([]);
  const [mappings, setMappings] = useState<Mapping[]>([]);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [feedEnabled, setFeedEnabled] = useState(true);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [catalog, setCatalog] = useState<CatalogClient[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [telegramId, setTelegramId] = useState('');
  const [role, setRole] = useState<'user' | 'admin'>('user');
  const [viewerId, setViewerId] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [mapSubject, setMapSubject] = useState('');
  const [instance, setInstance] = useState('');
  const [clientId, setClientId] = useState('');

  const refresh = useCallback(async () => {
    const [u, a, m, l, f, o, c] = await Promise.all([
      api<User[]>('/api/admin/users'), api<Grant[]>('/api/admin/acl'),
      api<Mapping[]>('/api/admin/clients'), api<Audit[]>('/api/admin/audit'),
      api<{ enabled: boolean }>('/api/admin/live-feed'), api<Overview>('/api/admin/overview'),
      api<{ clients: CatalogClient[] }>('/api/admin/available-clients').catch(() => ({ clients: [] })),
    ]);
    setUsers(u); setGrants(a); setMappings(m); setAudit(l); setFeedEnabled(f.enabled); setOverview(o); setCatalog(c.clients);
  }, []);

  useEffect(() => {
    if (open) void refresh().catch((e: unknown) => setError(e instanceof Error ? e.message : 'Load failed'));
  }, [open, refresh]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await fn(); await refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Request failed'); }
    finally { setBusy(false); }
  };
  const addUser = (e: FormEvent) => {
    e.preventDefault();
    void act(() => api('/api/admin/users', { method: 'POST', body: JSON.stringify({ telegramId, role }) }));
    setTelegramId('');
  };
  const setGrant = (e: FormEvent) => {
    e.preventDefault();
    void act(() => api('/api/admin/acl', { method: 'POST', body: JSON.stringify({ viewerId, subjectId, allowed: true }) }));
  };
  const setMapping = (e: FormEvent) => {
    e.preventDefault();
    void act(() => api('/api/admin/clients', { method: 'POST', body: JSON.stringify({ subjectId: mapSubject, instance, clientId, allowed: true }) }));
  };

  if (!open) return null;

  return <section className="admin-panel" aria-label="Administration">
    <div className="admin-head"><div><span className="eyebrow">Access control</span><h2>Admin console</h2></div>
      <button type="button" onClick={onClose} aria-label="Close admin console">Close</button>
      <button type="button" disabled={busy} onClick={() => void act(async () => { await api('/api/admin/live-feed', { method: 'POST', body: JSON.stringify({ enabled: !feedEnabled }) }); })}>
        Live Feed: {feedEnabled ? 'ON' : 'OFF'}
      </button>
    </div>
    {error && <p className="auth-error" role="alert">{error}</p>}
    {overview && <section className="admin-overview" aria-label="System overview">
      <h3>System overview</h3>
      <div className="admin-columns">
        <p>Users: <strong>{overview.users.active}</strong> active / {overview.users.disabled} disabled · {overview.users.admins} admins</p>
        <p>ACL grants: <strong>{overview.aclGrants}</strong> · Client mappings: <strong>{overview.clientMappings}</strong></p>
        <p>Atlas service: <strong>{overview.core.status ?? 'unknown'}</strong> · GeoIP: {overview.core.geoip ? 'ready' : 'unavailable'}{overview.core.uptimeSeconds !== undefined ? ' · uptime ' + Math.floor(overview.core.uptimeSeconds / 3600) + 'h' : ''}</p>
        <p>Live Feed: <strong>{feedEnabled ? 'ON' : 'OFF'}</strong> · OFF pauses event delivery only; Core polling and statistics continue.</p>
      </div>
      <h4>Resolver status</h4>
      <ul className="admin-list">{(overview.core.instances ?? []).map(instance => <li key={instance.name}>
        <code>{instance.name}</code><span>{instance.state}{instance.message ? ' · ' + instance.message : ''}</span>
      </li>)}</ul>
    </section>}
    <form className="admin-form" onSubmit={addUser}>
      <h3>Add / restore Telegram user</h3>
      <input value={telegramId} onChange={e => setTelegramId(e.target.value)} inputMode="numeric" pattern="[0-9]{5,20}" placeholder="Telegram numeric ID" required />
      <select value={role} onChange={e => setRole(e.target.value as 'user' | 'admin')}><option value="user">User</option><option value="admin">Admin</option></select>
      <button disabled={busy}>Save user</button>
    </form>
    <div className="admin-columns">
      <form className="admin-form" onSubmit={setGrant}>
        <h3>Grant viewer → target</h3>
        <select value={viewerId} onChange={e => setViewerId(e.target.value)} required>
          <option value="">Choose viewer</option>
          {users.filter(u => u.active).map(u => <option key={u.telegramId} value={u.telegramId}>{u.telegramId} · {u.role}</option>)}
        </select>
        <select value={subjectId} onChange={e => setSubjectId(e.target.value)} required>
          <option value="">Choose target user</option>
          {users.filter(u => u.active).map(u => <option key={u.telegramId} value={u.telegramId}>{u.telegramId} · {u.role}</option>)}
        </select>
        <button disabled={busy}>Grant access</button>
      </form>
      <form className="admin-form" onSubmit={setMapping}>
        <h3>Map Client ID</h3>
        <select value={mapSubject} onChange={e => setMapSubject(e.target.value)} required>
          <option value="">Choose Client ID owner</option>
          {users.filter(u => u.active).map(u => <option key={u.telegramId} value={u.telegramId}>{u.telegramId} · {u.role}</option>)}
        </select>
        <select value={instance} onChange={e => { setInstance(e.target.value); setClientId(''); }} required>
          <option value="">Choose resolver</option>
          {[...new Set(catalog.map(c => c.instance))].map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <select value={clientId} onChange={e => setClientId(e.target.value)} required disabled={!instance}>
          <option value="">Choose exact Client ID / address</option>
          {catalog.filter(c => c.instance === instance).map(c => <option key={c.instance + ':' + c.id + ':' + c.name} value={c.id}>{c.id}{c.name ? ' · ' + c.name : ''}</option>)}
        </select>
        {catalog.length === 0 && <small>Resolver client catalog unavailable. Check AdGuard connectivity before assigning a mapping.</small>}
        <button disabled={busy}>Add mapping</button>
      </form>
    </div>
    <h3>Telegram users</h3>
    <ul className="admin-list">{users.map(u => <li key={u.telegramId}><code>{u.telegramId}</code>
      <span>{u.active ? 'active' : 'disabled'} · {mappings.filter(m => m.subjectId === u.telegramId).length} Client IDs · {grants.filter(g => g.subjectId === u.telegramId).length} viewers</span>
      {u.active && <select aria-label={'Role for ' + u.telegramId} value={u.role} disabled={busy || u.telegramId === overview?.actorTelegramId || (u.role === 'admin' && users.filter(x => x.active && x.role === 'admin').length <= 1)} onChange={e => void act(() => api('/api/admin/users/role', { method: 'POST', body: JSON.stringify({ telegramId: u.telegramId, role: e.target.value }) }))}>
        <option value="user">User</option><option value="admin">Admin</option>
      </select>}
      {u.active && <button type="button" disabled={busy || u.telegramId === overview?.actorTelegramId || (users.filter(x => x.active && x.role === 'admin').length <= 1 && u.role === 'admin')} onClick={() => void act(() => api('/api/admin/users/disable', { method: 'POST', body: JSON.stringify({ telegramId: u.telegramId }) }))}>Disable</button>}
    </li>)}</ul>
    <h3>ACL grants</h3>
    <ul className="admin-list">{grants.map(g => <li key={g.viewerId + ':' + g.subjectId}><code>{g.viewerId} → {g.subjectId}</code>
      {g.viewerId !== g.subjectId && <button type="button" disabled={busy} onClick={() => void act(() => api('/api/admin/acl', { method: 'POST', body: JSON.stringify({ ...g, allowed: false }) }))}>Revoke</button>}</li>)}</ul>
    <h3>Client mappings · owner → resolver → exact Client ID</h3>
    <ul className="admin-list">{mappings.map(m => <li key={m.subjectId + ':' + m.instance + ':' + m.clientId}><code>{m.subjectId} · {m.instance} · {m.clientId}</code>
      <button type="button" disabled={busy} onClick={() => void act(() => api('/api/admin/clients', { method: 'POST', body: JSON.stringify({ ...m, allowed: false }) }))}>Remove</button></li>)}</ul>
    <h3>Audit log <small>(access and administration metadata only)</small></h3>
    <ul className="admin-list">{audit.map((a, i) => <li key={i}><code>{new Date(a.createdAt).toLocaleString()}</code><span>{a.actorId ?? 'system'} · {a.action} · {a.target ?? '—'}</span></li>)}</ul>
  </section>;
}
