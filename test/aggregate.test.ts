import { describe, expect, it } from 'vitest';
import { aggregatePublicStats } from '../src/server/aggregate';
import type { AtlasEvent } from '../src/shared/types';

describe('public aggregate statistics', () => {
  it('combines events across clients without returning client or instance identity', () => {
    const now = Date.now();
    const events: AtlasEvent[] = [
      { id: '1', t: now - 10_000, instance: 'dnscore1', client: 'phone', clientId: 'private-a', domain: 'example.com', qtype: 'A', cls: 'allowed', dest: { lat: 1, lon: 1, country: 'Vietnam', cc: 'VN' } },
      { id: '2', t: now - 5_000, instance: 'dnscore2', client: 'tablet', clientId: 'private-b', domain: 'example.com', qtype: 'AAAA', cls: 'blocked', dest: { lat: 2, lon: 2, country: 'Vietnam', cc: 'VN' } },
      { id: '3', t: now - 2_000, instance: 'dnscore2', client: 'laptop', clientId: 'private-c', domain: 'other.test', qtype: 'A', cls: 'allowed' },
    ];
    const result = aggregatePublicStats(events, 15, now);
    expect(result.total).toBe(3);
    expect(result.byClass.allowed).toBe(2);
    expect(result.byClass.blocked).toBe(1);
    expect(result.blockedShare).toBeCloseTo(1 / 3);
    expect(result.topDomains[0]).toMatchObject({ label: 'example.com', count: 2 });
    expect(result.topCountries[0]).toMatchObject({ label: 'Vietnam', cc: 'VN', count: 2 });
    expect(JSON.stringify(result)).not.toMatch(/private-a|private-b|private-c|dnscore1|dnscore2/);
  });

  it('excludes events outside the configured rolling window', () => {
    const now = Date.now();
    const event: AtlasEvent = { id: 'old', t: now - 16 * 60_000, instance: 'dnscore1', client: 'device', clientId: 'private', domain: 'old.test', qtype: 'A', cls: 'blocked' };
    expect(aggregatePublicStats([event], 15, now).total).toBe(0);
  });
});
