import { createServer, type IncomingMessage, type Server } from 'node:http';
import { byteLimit, invalidConfiguration, positiveInteger } from './errors.js';

export interface OtlpServerOptions {
  handler: (request: Request) => Promise<Response>;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  readTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

// Keep cancellation separate from destroying the socket, so a limit rejection
// can flush its HTTP response before an unfinished request connection is closed.
function incomingBody(request: IncomingMessage, maxBytes: number): ReadableStream<Uint8Array> {
  let dispose = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let size = 0;
      const cleanup = () => {
        request.removeListener('data', data);
        request.removeListener('end', end);
        request.removeListener('error', error);
        request.removeListener('aborted', aborted);
      };
      const error = () => { cleanup(); controller.error(new Error('Analytics request interrupted')); };
      const aborted = () => error();
      const end = () => { cleanup(); controller.close(); };
      const data = (chunk: Buffer) => {
        request.pause();
        size += chunk.length;
        if (size > maxBytes) { cleanup(); controller.error(byteLimit()); return; }
        controller.enqueue(chunk);
      };
      dispose = () => { cleanup(); request.pause(); };
      request.pause();
      request.on('data', data);
      request.once('end', end);
      request.once('error', error);
      request.once('aborted', aborted);
    },
    pull() { request.resume(); },
    cancel() { dispose(); },
  }, { highWaterMark: 0 });
}

export async function serveOtlpReceiver(options: OtlpServerOptions): Promise<{
  server: Server;
  close: () => Promise<void>;
}> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4318;
  if (typeof options.handler !== 'function' || typeof host !== 'string' || !host ||
      !Number.isSafeInteger(port) || port < 0 || port > 65_535) invalidConfiguration();
  const maxBodyBytes = positiveInteger(options.maxBodyBytes, 1_048_576);
  const readTimeoutMs = positiveInteger(options.readTimeoutMs, 10_000);
  const shutdownTimeoutMs = positiveInteger(options.shutdownTimeoutMs, 5000);
  const server = createServer({
    requestTimeout: readTimeoutMs,
    headersTimeout: readTimeoutMs,
    connectionsCheckingInterval: Math.min(1000, readTimeoutMs),
    maxHeaderSize: 16_384,
    keepAliveTimeout: 5000,
  }, async (incoming, outgoing) => {
    incoming.on('error', () => {});
    const aborted = new AbortController();
    const cancel = () => { if (!outgoing.writableEnded) aborted.abort(); };
    incoming.once('aborted', cancel);
    outgoing.once('close', cancel);
    let request: Request | undefined;
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (typeof value === 'string') headers.set(name, value);
        else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      }
      const method = incoming.method ?? 'POST';
      const body = method === 'GET' || method === 'HEAD' ? undefined : incomingBody(incoming, maxBodyBytes);
      request = new Request(new URL(incoming.url ?? '/', 'http://receiver.local'), {
        method, headers, signal: aborted.signal,
        ...(body ? { body, duplex: 'half' } : {}),
      } as RequestInit);
      const result = await options.handler(request);
      if (!outgoing.destroyed) {
        outgoing.writeHead(result.status, Object.fromEntries(result.headers));
        outgoing.end(Buffer.from(await result.arrayBuffer()), () => {
          if (!incoming.complete) incoming.destroy();
        });
      }
    } catch {
      if (!outgoing.headersSent && !outgoing.destroyed) {
        outgoing.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        outgoing.end('{"code":3,"message":"Invalid analytics request"}', () => {
          if (!incoming.complete) incoming.destroy();
        });
      } else if (!outgoing.destroyed) outgoing.end();
    } finally {
      incoming.removeListener('aborted', cancel);
      outgoing.removeListener('close', cancel);
      if (request?.body && !request.body.locked) void request.body.cancel().catch(() => {});
    }
  });
  server.maxHeadersCount = 32;
  server.maxRequestsPerSocket = 100;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
    });
  } catch (error) { server.close(); throw error; }
  let closing: Promise<void> | undefined;
  return { server, close() {
    closing ??= new Promise<void>(resolve => {
      const timer = setTimeout(() => { server.closeAllConnections(); resolve(); }, shutdownTimeoutMs);
      server.close(() => { clearTimeout(timer); resolve(); });
      server.closeIdleConnections();
    });
    return closing;
  } };
}
