// The presenter dashboard (design D9): a small local HTTP server and one static page.
//   scripts/dashboard.sh   (or: npm run dashboard)
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Client, Connection } from '@temporalio/client';
import { temporalSettings } from '../../orchestrator/src/connection';
import type { ApprovalDecisionInput } from '../../orchestrator/src/shared';
import { Releases } from './releases';
import { AzureView, azureSettingsFromEnv } from './azure';
import { BannerShipper } from './banner';

const PORT = Number(process.env.DASHBOARD_PORT ?? 4000);
const HOST = '127.0.0.1';
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const STATIC: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

async function main() {
  const t = temporalSettings();
  const connection = await Connection.connect({ address: t.address, tls: t.tls, apiKey: t.apiKey });
  const client = new Client({ connection, namespace: t.namespace });
  const releases = new Releases(client);
  const azure = new AzureView(azureSettingsFromEnv());
  const banner = new BannerShipper();
  const temporalUi = (process.env.TEMPORAL_UI_URL ?? 'http://localhost:8233').replace(/\/$/, '');
  const config = {
    temporalUi,
    namespace: t.namespace,
    workflowUrlPrefix: `${temporalUi}/namespaces/${encodeURIComponent(t.namespace)}/workflows/`,
    stagingUrl: process.env.STAGING_URL,
    prodUrl: process.env.PROD_URL,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // Only answer requests addressed to this machine (guards against DNS rebinding).
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? ''))
      return json(res, 403, { error: 'forbidden' });
    try {
      if (req.method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        // Read before sending headers, so a failed read can still become a 500.
        const body = await readFile(path.join(PUBLIC_DIR, file));
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
        return res.end(body);
      }
      if (req.method === 'GET' && url.pathname === '/api/overview') {
        const [list, az] = await Promise.all([releases.list(), azure.snapshot()]);
        return json(res, 200, { config, releases: list, azure: az, banner: banner.status() });
      }
      const m = url.pathname.match(/^\/api\/releases\/([^/]+)(\/approval)?$/);
      if (m && req.method === 'GET' && !m[2]) {
        return json(res, 200, await releases.get(decodeURIComponent(m[1])));
      }
      // Write endpoints only accept JSON: browsers can't send that cross-site without a CORS
      // preflight, which this server never approves.
      if (req.method === 'POST' && !isJson(req))
        return json(res, 415, { error: 'Expected application/json' });
      if (m && req.method === 'POST' && m[2]) {
        const body = (await readJson(req)) as Partial<ApprovalDecisionInput>;
        if (body.decision !== 'approve' && body.decision !== 'reject')
          return json(res, 400, { ok: false, error: 'decision must be approve or reject' });
        const result = await releases.decide(decodeURIComponent(m[1]), {
          reviewer: String(body.reviewer ?? ''),
          decision: body.decision,
          reason: body.reason ? String(body.reason) : undefined,
        });
        return json(res, result.ok ? 200 : 409, result);
      }
      if (req.method === 'POST' && url.pathname === '/api/banner') {
        return json(res, 200, await banner.ship());
      }
      json(res, 404, { error: 'not found' });
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`Dashboard on http://localhost:${PORT} (Temporal ${t.address}, namespace ${t.namespace})`);
    if (!azureSettingsFromEnv())
      console.log('Azure settings not found: traffic split and build servers are hidden.');
  });
  const stop = () => server.close(() => connection.close().finally(() => process.exit(0)));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  // A response that has already started can't take an error status; end it instead of throwing,
  // which would escape the request handler and stop the server.
  if (res.headersSent) return void res.end();
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function isJson(req: http.IncomingMessage): boolean {
  return (req.headers['content-type'] ?? '').split(';')[0].trim() === 'application/json';
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 10_000) throw new Error('request body too large');
  }
  return data ? JSON.parse(data) : {};
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
