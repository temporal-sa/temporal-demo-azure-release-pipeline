import http from 'node:http';
import { BANNER } from './banner';
import type { ServiceConfig } from './config';

export interface HealthResult {
  ok: boolean;
  checks: Record<string, 'pass' | 'fail'>;
}

export function checkHealth(_config: ServiceConfig): HealthResult {
  const checks: HealthResult['checks'] = { process: 'pass' };
  return { ok: Object.values(checks).every((c) => c === 'pass'), checks };
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

export function createApp(config: ServiceConfig): http.Server {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });

    switch (url.pathname) {
      case '/':
        return send(res, 200, { banner: BANNER, env: config.appEnv, commit: config.commitSha });
      case '/health': {
        const health = checkHealth(config);
        return send(res, health.ok ? 200 : 500, health);
      }
      case '/version':
        return send(res, 200, { commit: config.commitSha, env: config.appEnv });
      case '/api/greeting': {
        const name = (url.searchParams.get('name') ?? 'world').slice(0, 64);
        return send(res, 200, { greeting: `Hello, ${name}!` });
      }
      default:
        return send(res, 404, { error: 'not found' });
    }
  });
}
