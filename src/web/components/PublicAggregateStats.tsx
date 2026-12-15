import { useEffect, useState, type CSSProperties } from 'react';
import type { QueryClass } from '../../shared/types';
import { PublicDevices } from './PublicDevices';
import { fmt, fmtCompact, fmtShare } from './bits';

interface Row {
  key: string;
  label: string;
  count: number;
  cc?: string;
}

interface Stats {
  total: number;
  perMinute: number;
  byClass: Record<QueryClass, number>;
  blockedShare: number;
  buckets: [number, number, number][];
  topCountries: Row[];
  topDomains: Row[];
  countries: number;
}

function TopRows({ title, rows, countries = false }: { title: string; rows: Row[]; countries?: boolean }) {
  const max = Math.max(1, rows[0]?.count ?? 1);
  return <section className="block">
    <h3 className="eyebrow">{title}</h3>
    {rows.length === 0 ? <p className="empty">Waiting for aggregate data…</p> : <ol className="bars">
      {rows.map((row) => <li key={row.key}>
        <div className="bar" style={{ '--w': Math.max(0.02, row.count / max).toFixed(3) } as CSSProperties}>
          <span className={countries ? 'bar-label' : 'bar-label mono'}>{countries && row.cc ? <span className="cc">{row.cc}</span> : null}{row.label}</span>
          <span className="bar-count">{fmtCompact(row.count)}</span>
        </div>
      </li>)}
    </ol>}
  </section>;
}

export function PublicAggregateStats({ windowMinutes }: { windowMinutes: number }) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    const load = () => fetch('/api/public/stats', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Aggregate statistics unavailable');
        return await response.json() as Stats;
      })
      .then((data) => { if (active) { setStats(data); setFailed(false); } })
      .catch(() => { if (active) setFailed(true); });
    void load();
    const timer = window.setInterval(() => { void load(); }, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  const seen = stats ? Object.values(stats.byClass).reduce((sum, count) => sum + count, 0) : 0;
  const max = Math.max(1, ...(stats?.buckets ?? []).map((bucket) => bucket[0] + bucket[1] + bucket[2]));

  return <aside className="panel stats" aria-label="Public aggregate counters">
    <div className="hero">
      <div className="metric">
        <span className="eyebrow">Queries · {windowMinutes} min</span>
        <strong className="metric-value">{fmtCompact(stats?.total ?? 0)}</strong>
        <span className="metric-sub">{fmt(stats?.perMinute ?? 0)} in the last minute</span>
      </div>
      <div className="metric metric-blocked">
        <span className="eyebrow">Blocked</span>
        <strong className="metric-value">{fmtShare(stats?.blockedShare ?? 0)}</strong>
        <span className="metric-sub">{fmt(stats?.byClass.blocked ?? 0)} refused</span>
      </div>
    </div>
    {stats && <div className="spark" aria-hidden>
      {stats.buckets.map((bucket, index) => {
        const total = bucket[0] + bucket[1] + bucket[2];
        return <i key={index} style={{
          '--h': `${total === 0 ? 0 : Math.max(4, total / max * 100)}%`,
          '--blocked': total === 0 ? '0%' : `${bucket[1] / total * 100}%`,
        } as React.CSSProperties} />;
      })}
    </div>}
    <div className="spark-axis" aria-hidden><span>−{windowMinutes} min</span><span>now</span></div>
    <section className="block">
      <h3 className="eyebrow">Query classes</h3>
      {stats ? <ul className="classes">
        {(['allowed', 'blocked', 'local', 'noanswer'] as QueryClass[]).map((kind) => <li key={kind}>
          <span className={`class class-${kind}`}><span className="class-name">{kind}</span><span className="class-count">{fmtCompact(stats.byClass[kind])}</span><span className="class-share">{seen ? fmtShare(stats.byClass[kind] / seen) : '—'}</span></span>
        </li>)}
      </ul> : <p className="empty">{failed ? 'Aggregate statistics temporarily unavailable.' : 'Loading aggregate statistics…'}</p>}
    </section>
    <PublicDevices />
    <TopRows title={`Top countries${stats?.countries ? ` · ${stats.countries}` : ''}`} rows={stats?.topCountries ?? []} countries />
    <TopRows title="Top domains" rows={stats?.topDomains ?? []} />
  </aside>;
}
