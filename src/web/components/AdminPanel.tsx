import { useCallback, useEffect, useState, type FormEvent } from 'react';

type User = { telegramId: string; role: 'admin' | 'user'; active: boolean };
type Grant = { viewerId: string; subjectId: string };
type Mapping = { subjectId: string; instance: string; clientId: string };
type Audit = { actorId: string | null; action: string; target: string | null; createdAt: number };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, credentials: 'same-origin', cache: 'no-store',
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } });
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

/** Small admin console. All authorization and validation remain server-side. */
export function AdminPanel() {
  const [users, setUsers] = useState<User[]>([]);
  const [grants, setGrants] = useState<Grant[]>([]);
  const [mappings, setMappings] = useState<Mapping[]>([]);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [feedEnabled, setFeedEnabled] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(true);
  const [telegramId, setTelegramId] = useState('');
  const [role, setRole] = useState<'user' | 'admin'>('user');
  const [viewerId, setViewerId] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [mapSubject, setMapSubject] = useState('');
  const [instance, setInstance] = useState('');
  const [clientId, setClientId] = useState('');

  const refresh = useCallback(async () => {
    const [u, a, m, l, f] = await Promise.all([
      api<User[]>('/api/admin/users'), api<Grant[]>('/api/admin/acl'),
      api<Mapping[]>('/api/admin/clients'), api<Audit[]>('/api/admin/audit'),
      api<{ enabled: boolean }>('/api/admin/live-feed'),
    ]);
    setUsers(u); setGrants(a); setMappings(m); setAudit(l); setFeedEnabled(f.enabled);
  }, []);

  useEffect(() => { void refresh().catch((e: unknown) => setError(e instanceof Error ? e.message : 'Load failed')); }, [refresh]);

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

  if (!open) return <button type="button" className="admin-open" onClick={() => setOpen(true)}>Open admin console</button>;

  return <section className="admin-panel" aria-label="Administration">
    <div className="admin-head"><div><span className="eyebrow">Access control</span><h2>Admin console</h2></div>
      <button type="button" onClick={() => setOpen(false)} aria-label="Close admin console">Close</button>
      <button type="button" disabled={busy} onClick={() => void act(async () => { await api('/api/admin/live-feed', { method: 'POST', body: JSON.stringify({ enabled: !feedEnabled }) }); })}>
        Live Feed: {feedEnabled ? 'ON' : 'OFF'}
      </button>
    </div>
    {error && <p className="auth-error" role="alert">{error}</p>}
    <form className="admin-form" onSubmit={addUser}>
      <h3>Add / restore Telegram user</h3>
      <input value={telegramId} onChange={e => setTelegramId(e.target.value)} inputMode="numeric" pattern="[0-9]{5,20}" placeholder="Telegram numeric ID" required />
      <select value={role} onChange={e => setRole(e.target.value as 'user' | 'admin')}><option value="user">User</option><option value="admin">Admin</option></select>
      <button disabled={busy}>Save user</button>
    </form>
    <div className="admin-columns">
      <form className="admin-form" onSubmit={setGrant}>
        <h3>Grant viewer → target</h3>
        <input value={viewerId} onChange={e => setViewerId(e.target.value)} placeholder="Viewer Telegram ID" required />
        <input value={subjectId} onChange={e => setSubjectId(e.target.value)} placeholder="Target Telegram ID" required />
        <button disabled={busy}>Grant access</button>
      </form>
      <form className="admin-form" onSubmit={setMapping}>
        <h3>Map Client ID</h3>
        <input value={mapSubject} onChange={e => setMapSubject(e.target.value)} placeholder="Owner Telegram ID" required />
        <input value={instance} onChange={e => setInstance(e.target.value)} placeholder="AGH instance name" required />
        <input value={clientId} onChange={e => setClientId(e.target.value)} placeholder="AdGuard Client ID / address" required />
        <button disabled={busy}>Add mapping</button>
      </form>
    </div>
    <h3>Telegram users</h3>
    <ul className="admin-list">{users.map(u => <li key={u.telegramId}><code>{u.telegramId}</code><span>{u.role} · {u.active ? 'active' : 'disabled'}</span>
      {u.active && <button type="button" disabled={busy} onClick={() => void act(() => api('/api/admin/users/disable', { method: 'POST', body: JSON.stringify({ telegramId: u.telegramId }) }))}>Disable</button>}</li>)}</ul>
    <h3>ACL grants</h3>
    <ul className="admin-list">{grants.map(g => <li key={g.viewerId + ':' + g.subjectId}><code>{g.viewerId} → {g.subjectId}</code>
      {g.viewerId !== g.subjectId && <button type="button" disabled={busy} onClick={() => void act(() => api('/api/admin/acl', { method: 'POST', body: JSON.stringify({ ...g, allowed: false }) }))}>Revoke</button>}</li>)}</ul>
    <h3>Client mappings</h3>
    <ul className="admin-list">{mappings.map(m => <li key={m.subjectId + ':' + m.instance + ':' + m.clientId}><code>{m.subjectId} · {m.instance} · {m.clientId}</code>
      <button type="button" disabled={busy} onClick={() => void act(() => api('/api/admin/clients', { method: 'POST', body: JSON.stringify({ ...m, allowed: false }) }))}>Remove</button></li>)}</ul>
    <h3>Audit log <small>(access and administration metadata only)</small></h3>
    <ul className="admin-list">{audit.map((a, i) => <li key={i}><code>{new Date(a.createdAt).toLocaleString()}</code><span>{a.actorId ?? 'system'} · {a.action} · {a.target ?? '—'}</span></li>)}</ul>
  </section>;
}
