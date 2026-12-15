import type { AtlasEvent, QueryClass } from '../shared/types';

export interface AggregateRow {
  key: string;
  label: string;
  count: number;
  blocked: number;
  cc?: string;
}

export interface PublicAggregateStats {
  total: number;
  perMinute: number;
  byClass: Record<QueryClass, number>;
  blockedShare: number;
  buckets: [number, number, number][];
  topCountries: AggregateRow[];
  topDomains: AggregateRow[];
  countries: number;
}

function top(map: Map<string, AggregateRow>, limit: number): AggregateRow[] {
  return [...map.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, limit);
}

function bump(map: Map<string, AggregateRow>, key: string, label: string, event: AtlasEvent, cc?: string): void {
  let row = map.get(key);
  if (!row) {
    row = { key, label, count: 0, blocked: 0, cc };
    map.set(key, row);
  }
  row.count++;
  if (event.cls === 'blocked') row.blocked++;
}

/** Public receives only aggregate counters; raw events and client identities never leave the server. */
export function aggregatePublicStats(events: AtlasEvent[], windowMinutes: number, now = Date.now()): PublicAggregateStats {
  const windowMs = windowMinutes * 60_000;
  const start = now - windowMs;
  const bucketCount = 60;
  const bucketMs = windowMs / bucketCount;
  const byClass: Record<QueryClass, number> = { allowed: 0, blocked: 0, local: 0, noanswer: 0 };
  const buckets: [number, number, number][] = Array.from({ length: bucketCount }, () => [0, 0, 0]);
  const countries = new Map<string, AggregateRow>();
  const domains = new Map<string, AggregateRow>();
  let total = 0;
  let perMinute = 0;

  for (const event of events) {
    if (event.t < start || event.t > now) continue;
    byClass[event.cls]++;
    total++;
    if (event.t >= now - 60_000) perMinute++;
    const bucket = Math.min(bucketCount - 1, Math.max(0, Math.floor((event.t - start) / bucketMs)));
    buckets[bucket]![event.cls === 'allowed' ? 0 : event.cls === 'blocked' ? 1 : 2]++;
    bump(domains, event.domain, event.domain, event);
    if (event.dest) {
      const key = event.dest.cc ?? event.dest.country ?? '??';
      bump(countries, key, event.dest.country ?? event.dest.cc ?? 'Unknown', event, event.dest.cc);
    }
  }

  const seen = Object.values(byClass).reduce((sum, count) => sum + count, 0);
  return {
    total,
    perMinute,
    byClass,
    blockedShare: seen > 0 ? byClass.blocked / seen : 0,
    buckets,
    topCountries: top(countries, 6),
    topDomains: top(domains, 6),
    countries: countries.size,
  };
}
