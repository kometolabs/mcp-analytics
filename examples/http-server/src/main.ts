import { createServer, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { closeAnalytics } from '@kometolabs/mcp-analytics';
import { createReportsHandler } from './server.js';

// Analytics reads MCP_ANALYTICS_URL and, for user metrics,
// MCP_ANALYTICS_IDENTITY_SECRET. Without them the server runs normally and
// prints one line to stderr.
const handler = createReportsHandler();
const port = Number(process.env.PORT ?? 3000);

// The whole body is read before the handler checks the token, so cap it.
// MCP JSON-RPC requests to this server are a few kilobytes.
const MAX_BODY_BYTES = 1024 * 1024;

class BodyTooLarge extends Error {}

async function toRequest(req: IncomingMessage): Promise<Request> {
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) throw new BodyTooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  // Throwing inside the loop stops reading and closes the connection.
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(chunk as Buffer);
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key, value);
  const body = Buffer.concat(chunks);
  return new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, {
    method: req.method ?? 'GET', headers, ...(body.length > 0 ? { body } : {}),
  });
}

const http = createServer(async (req, res) => {
  try {
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    const response = await handler.fetch(await toRequest(req));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).pipe(res);
    else res.end();
  } catch (error) {
    if (!res.headersSent) {
      if (error instanceof BodyTooLarge) res.writeHead(413, { connection: 'close' });
      else res.writeHead(500);
    }
    res.end();
  }
});

// Per-request servers rely on the regular one-second flush; send what is
// still queued before exiting on a signal.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    http.close();
    void handler.close().then(() => closeAnalytics()).finally(() => process.exit(0));
  });
}
http.listen(port, '127.0.0.1', () => process.stderr.write(`MCP server on http://127.0.0.1:${port}/mcp\n`));
