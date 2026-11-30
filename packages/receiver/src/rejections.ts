import type { ReceiverResult } from './index.js';

// Short operator hints. They describe the fix, never the request contents.
const HINTS: Readonly<Record<number, string>> = {
  400: 'check that the sender uses the MCP analytics OTLP profile',
  401: 'check the write key',
  403: 'check MCP_ANALYTICS_PROJECT_ID and the sender projectId',
  404: 'send OTLP logs to /v1/logs',
  405: 'send POST requests',
  408: 'the request body arrived too slowly',
  413: 'reduce the batch or request size',
  415: 'send JSON or Protobuf, optionally gzip-compressed',
  503: 'storage is unavailable or the receiver is busy',
};

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function describe(status: number): string {
  const hint = HINTS[status];
  return hint === undefined ? `HTTP ${status}` : `HTTP ${status} (${hint})`;
}

export interface RejectionLogOptions {
  log: (message: string) => void;
  intervalMs?: number;
}

/**
 * Logs the first rejection of each status at once, then a periodic summary of
 * later rejections. Messages contain statuses, counts, and hints only.
 */
export function createRejectionLog(options: RejectionLogOptions): {
  record: (result: ReceiverResult) => void;
  close: () => void;
} {
  const seen = new Set<number>();
  const pending = new Map<number, { requests: number; events: number }>();
  const log = (message: string) => { try { options.log(message); } catch { /* logging never affects ingestion */ } };
  const summarize = () => {
    if (pending.size === 0) return;
    const parts = [...pending].sort(([a], [b]) => a - b)
      .map(([status, count]) => `${describe(status)}: ${plural(count.requests, 'request')}, ${plural(count.events, 'event')}`);
    pending.clear();
    log(`Analytics receiver rejections since the last summary: ${parts.join('; ')}.`);
  };
  const timer = setInterval(summarize, options.intervalMs ?? 60_000);
  timer.unref();
  return {
    record({ status, events }) {
      if (status < 400) return;
      if (!seen.has(status)) {
        seen.add(status);
        log(`Analytics receiver rejected a request: ${describe(status)}, ${plural(events, 'event')}. Later rejections with this status are summarized periodically.`);
        return;
      }
      const count = pending.get(status) ?? { requests: 0, events: 0 };
      count.requests += 1;
      count.events += events;
      pending.set(status, count);
    },
    close() {
      clearInterval(timer);
      summarize();
    },
  };
}
