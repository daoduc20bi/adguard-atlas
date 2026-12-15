import { useEffect, useState, type CSSProperties } from 'react';

const IDS = ['pdns', 'pdns-non', 'pdns-yt', 'pdns-child'] as const;
type Device = { id: string; count: number };

export function PublicDevices() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    let active = true;
    fetch('/api/public/top-devices', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Aggregate statistics unavailable');
        const data = await response.json() as { devices?: Device[] };
        if (!active) return;
        const byId = new Map((data.devices ?? []).map((device) => [device.id, device.count]));
        setDevices(IDS.map((id) => ({ id, count: Math.max(0, Number(byId.get(id)) || 0) })));
        setAvailable(true);
      })
      .catch(() => { if (active) { setDevices(IDS.map((id) => ({ id, count: 0 }))); setAvailable(false); } });
    return () => { active = false; };
  }, []);

  return <section className="public-devices public-client-stats">
    <h3 className="eyebrow">Top devices</h3>
    <ol className="bars">{(devices.length ? devices : IDS.map((id) => ({ id, count: 0 }))).map((device) => <li key={device.id}>
      <div className="bar" style={{ '--w': Math.max(0, device.count / Math.max(1, ...devices.map((d) => d.count))) } as CSSProperties}>
        <span className="bar-label mono">{device.id}</span><span className="bar-count">{available ? new Intl.NumberFormat().format(device.count) : '—'}</span>
      </div>
    </li>)}</ol>
    <small>{available ? 'Counts from AdGuard Home aggregate statistics. No query domains or Query Log entries are exposed.' : 'Aggregate statistics are temporarily unavailable. Only these four Client IDs are public.'}</small>
  </section>;
}
