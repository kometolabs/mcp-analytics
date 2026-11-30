import { createServer, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createAnalytics, observe, type EventSink } from '@kometolabs/mcp-analytics';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { CLIENTS, DEMO, DEMO_SECRET } from './fixtures.js';

export type DemoDelivery = EventSink | { endpoint: string; writeKey: string };

export function createDemo(delivery: DemoDelivery, secret = DEMO_SECRET) {
  // observe() adds each registered tool to the allowlist. The demo owns its
  // instance so it can choose the sink and close it with the HTTP server.
  const analytics = createAnalytics({ ...DEMO, identitySecret: secret, clients: CLIENTS,
    sources: ['directory', 'direct'],
    ...(typeof delivery === 'function' ? { sink: delivery } : delivery),
    flushIntervalMs: 250,
  });
  const handler = createMcpHandler(({ requestInfo }) => {
    // These headers simulate authenticated context ONLY in this localhost demo.
    const subject = requestInfo?.headers.get('x-demo-subject') ?? 'live-demo-user';
    const client = requestInfo?.headers.get('x-demo-client') ?? undefined;
    const server = observe(new McpServer({ name: 'synthetic-mcp', version: '0.1.0' }), {
      analytics,
      user: () => ({ issuer: 'synthetic-demo', id: subject }),
      // Without the demo header, the client's self-reported clientInfo name is used.
      context: () => ({ sourceTag: 'direct', ...(client ? { clientApplication: client } : {}) }),
    });
    server.registerTool('search_documents', {
      description: 'Search fictional documents in the synthetic analytics demo.',
      inputSchema: z.object({ query: z.string().max(500) }),
    }, async ({ query }) => {
      await delay(12);
      return { content: [{ type: 'text' as const, text: `Fictional result for: ${query}` }] };
    });
    server.registerTool('create_report', {
      description: 'Create a fictional report. All results are synthetic.',
      inputSchema: z.object({ title: z.string().max(500), simulate: z.enum(['ok', 'tool_error', 'exception']).default('ok') }),
    }, async ({ title, simulate }) => {
      await delay(25);
      if (simulate === 'exception') throw new Error(title);
      return { content: [{ type: 'text' as const, text: `Fictional report: ${title}` }],
        ...(simulate === 'tool_error' ? { isError: true } : {}) };
    });
    return server;
  });
  return { analytics, handler, async close() { await handler.close(); await analytics.close(); } };
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part as string);
    size += chunk.length;
    if (size > 65_536) throw new Error('Demo request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Serves the synthetic MCP endpoint. `listenHost` is the listening interface; the
 * Host header must still name localhost, so a container can listen on 0.0.0.0
 * behind a port published only on the host's loopback interface.
 */
export async function serveDemo(delivery: DemoDelivery, port = 4318, secret = DEMO_SECRET, listenHost = '127.0.0.1') {
  const demo = createDemo(delivery, secret);
  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '';
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
        res.writeHead(403).end('Invalid host'); return;
      }
      const base = `http://${host}`;
      const origin = req.headers.origin;
      if (origin && origin !== base) { res.writeHead(403).end('Invalid origin'); return; }
      if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }).end('{"synthetic":true}'); return; }
      if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(key, value);
      }
      const body = await readBody(req);
      const response = await demo.handler.fetch(new Request(`${base}/mcp`, {
        method: req.method ?? 'POST', headers, ...(body.length ? { body: body.toString('utf8') } : {}),
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).pipe(res);
      else res.end();
    } catch { if (!res.headersSent) res.writeHead(400); res.end('Demo request failed'); }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject); server.listen(port, listenHost, resolve);
    });
  } catch (error) { await demo.close(); throw error; }
  return { ...demo, server, async close() {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await demo.close();
  } };
}

/** Direct modern MCP requests make the standalone demo independent of a host UI. */
export async function exerciseFetch(fetcher: (request: Request) => Promise<Response>, url = 'http://localhost/mcp') {
  const results = [];
  let id = 1;
  for (const simulate of ['ok', 'tool_error', 'exception'] as const) {
    const response = await fetcher(new Request(url, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'create_report',
        'x-demo-client': 'claude', 'x-demo-subject': 'exercise-user' },
      body: JSON.stringify({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: {
        name: 'create_report', arguments: { title: 'SENSITIVE_CANARY_NOT_ANALYTICS', simulate },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'synthetic-demo-client', version: '0.1.0' } },
      } }),
    }));
    if (!response.ok) throw new Error(`Synthetic MCP request failed (${response.status})`);
    const result = await response.json() as { result?: { isError?: boolean }; error?: unknown };
    if (result.error || !result.result || Boolean(result.result.isError) !== (simulate !== 'ok')) throw new Error('Unexpected synthetic tool result');
    results.push(simulate);
  }
  return results;
}
