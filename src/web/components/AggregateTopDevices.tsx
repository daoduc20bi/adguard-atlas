import { useEffect, useState, type CSSProperties } from 'react';

type Device = { instance: string; id: string; count: number };

const number = new Intl.NumberFormat();

export function AggregateTopDevices() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    let active = true;
    fetch('/api/stats/top-devices', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Aggregate statistics unavailable');
        const data = await response.json() as { devices?: Device[] };
        if (!active) return;
        setDevices((data.devices ?? []).filter((device) => Number.isFinite(device.count) && device.count >= 0));
        setState('ready');
      })
      .catch(() => { if (active) setState('error'); });
    return () => { active = false; };
  }, []);

  const max = devices[0]?.count || 1;
  return (
    <section className="block aggregate-top-devices">
      <h3 className="eyebrow">Top devices</h3>
      {state === 'loading' ? <p className="empty">Loading AdGuard statistics…</p>
        : state === 'error' ? <p className="empty">AdGuard aggregate statistics unavailable.</p>
          : devices.length === 0 ? <p className="empty">No aggregate device statistics.</p>
            : <ol className="bars">
              {devices.map((device) => (
                <li key={device.instance + ':' + device.id}>
                  <div className="bar" style={{ '--bar-width': `${Math.max(0, Math.min(100, device.count / max * 100))}%` } as React.CSSProperties}>
                    <span className="bar-label mono">{device.id}<small className="aggregate-instance"> · {device.instance}</small></span>
                    <span className="bar-count">{number.format(device.count)}</span>
                  </div>
                </li>
              ))}
            </ol>}
      <p className="aggregate-note">Counts from AdGuard Home aggregate statistics, not Atlas’ rolling 15-minute window.</p>
    </section>
  );
}
