import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { AdGuardClient } from '../src/server/adguard';
import type { InstanceConfig } from '../src/server/config';

describe('aggregate public device statistics', () => {
  it('maps aggregate counters to exact public Client IDs even when display names overlap', async () => {
    const requestPaths: string[] = [];
    const server = http.createServer((req, res) => {
      requestPaths.push(req.url ?? '');
      expect(req.headers.authorization).toBe('Basic ' + Buffer.from('atlas:secret').toString('base64'));
      res.setHeader('content-type', 'application/json');
      if (req.url === '/control/stats') {
        res.end(JSON.stringify({ top_clients: [{ pdns: 10 }, { 'pdns-non': 5 }, { private: 900 }] }));
      } else if (req.url === '/control/clients') {
        res.end(JSON.stringify({ clients: [
          { name: 'Shared display name', ids: ['pdns'] },
          { name: 'Shared display name', ids: ['pdns-non'] },
          { name: 'Private device', ids: ['private'] },
        ] }));
      } else {
        res.statusCode = 404; res.end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No test server address');
      const instance: InstanceConfig = {
        index: 1, name: 'dnscore1', legacyName: 'primary', url: `http://127.0.0.1:${address.port}`,
        user: 'atlas', password: 'secret', insecureTls: false,
      };
      const client = new AdGuardClient(instance);
      expect(await client.fetchTopDeviceCounts(['pdns', 'pdns-non', 'pdns-yt', 'pdns-child'])).toEqual({
        pdns: 10, 'pdns-non': 5, 'pdns-yt': 0, 'pdns-child': 0,
      });
      expect(new Set(requestPaths)).toEqual(new Set(['/control/stats', '/control/clients']));
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
