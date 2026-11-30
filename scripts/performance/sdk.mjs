import assert from 'node:assert/strict';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createAnalytics } from '../../packages/sdk/dist/index.js';
import { cpuMs, percentile, summarize } from './stats.mjs';

assert.equal(typeof global.gc, 'function', 'run the benchmark worker with --expose-gc');
const result = Object.freeze({ content: Object.freeze([{ type: 'text', text: 'Synthetic benchmark result' }]) });
const handler = async () => result;
const contexts = Array.from({ length: 100 }, (_, index) => ({
  subject: { issuer: 'synthetic-auth', tenant: 'fixture', id: `synthetic-subject-${index}` },
  clientApplication: 'claude', sourceTag: 'direct', operationId: `synthetic-operation-${index}`,
}));
const options = { projectId: 'demo', serverId: 'sdk-benchmark', environment: 'benchmark',
  identitySecret: 'synthetic-benchmark-hmac-secret-at-least32bytes',
  tools: ['search_documents'], clients: ['claude'], sources: ['direct'] };
const collectMemory = () => { global.gc(); return process.memoryUsage(); };

async function micro() {
  let accepted = 0;
  const analytics = createAnalytics({ ...options, flushIntervalMs: 0, sink: async events => { accepted += events.length; } });
  const observations = 5000;
  const rounds = [];
  async function run(instrumented, count = observations) {
    const samples = new Float64Array(count);
    let timedMs = 0;
    const cpu = process.cpuUsage();
    for (let offset = 0; offset < count; offset += 100) {
      const batchStart = performance.now();
      for (let index = offset; index < Math.min(offset + 100, count); index++) {
        const start = performance.now();
        const value = instrumented
          ? await analytics.observeTool('search_documents', handler, contexts[index % contexts.length]) : await handler();
        samples[index] = performance.now() - start;
        if (value !== result) throw new Error('Handler result changed');
      }
      timedMs += performance.now() - batchStart;
      if (instrumented) await analytics.flush(); // Sink work is outside the call-path timing window.
    }
    return { latencyMs: summarize(samples), callPathEventsPerSecond: count * 1000 / timedMs,
      cpuMs: cpuMs(cpu), timedMs };
  }
  await run(false, 1000); await run(true, 1000);
  for (let index = 0; index < 7; index++) {
    collectMemory();
    let baseline; let instrumented;
    if (index % 2 === 0) { baseline = await run(false); instrumented = await run(true); }
    else { instrumented = await run(true); baseline = await run(false); }
    rounds.push({ order: index % 2 === 0 ? 'baseline-first' : 'sdk-first', baseline, instrumented,
      p50DifferenceMs: instrumented.latencyMs.p50 - baseline.latencyMs.p50,
      p95DifferenceMs: instrumented.latencyMs.p95 - baseline.latencyMs.p95 });
  }
  await analytics.close();
  assert.equal(accepted, 1000 + observations * rounds.length);
  assert.equal(analytics.getStats().dropped, 0);
  return { observationsPerRound: observations, rounds,
    medianP50DifferenceMs: percentile(rounds.map(item => item.p50DifferenceMs), 0.5),
    medianP95DifferenceMs: percentile(rounds.map(item => item.p95DifferenceMs), 0.5),
    note: 'Awaited constant handler, HMAC subject and operation, in-memory committed sink; explicit batch-100 flush is outside latency timing.' };
}

async function queue() {
  // Warm the same validation/hash/allocation paths before measuring retained heap.
  const warm = createAnalytics({ ...options, flushIntervalMs: 0, sink: async () => {} });
  for (let index = 0; index < 1000; index++) {
    await warm.observeTool('search_documents', handler, contexts[index % contexts.length]);
    if (index % 100 === 99) await warm.flush();
  }
  await warm.close();
  const analytics = createAnalytics({ ...options, flushIntervalMs: 0, sink: () => new Promise(() => {}) });
  const samples = new Float64Array(9000);
  const empty = collectMemory();
  for (let index = 0; index < 1000; index++) await analytics.observeTool('search_documents', handler, contexts[index % contexts.length]);
  await analytics.flush({ timeoutMs: 10 });
  const full = collectMemory();
  const fullStats = analytics.getStats();
  for (let index = 0; index < samples.length; index++) {
    const start = performance.now();
    const value = await analytics.observeTool('search_documents', handler, contexts[index % contexts.length]);
    samples[index] = performance.now() - start;
    assert.equal(value, result);
  }
  const overflow = collectMemory();
  const overflowStats = analytics.getStats();
  assert.equal(fullStats.queued, 1000);
  assert.equal(overflowStats.queued, 1000);
  assert.equal(overflowStats.queuedBytes, fullStats.queuedBytes);
  assert.ok(overflowStats.queuedBytes <= 1_048_576);
  assert.equal(overflowStats.dropped, 9000);
  const start = performance.now();
  await analytics.close({ timeoutMs: 20 });
  const closeMs = performance.now() - start;
  assert.equal(analytics.getStats().queued, 0);
  return { empty, full, overflow, fullStats, overflowStats,
    retainedFullHeapBytes: full.heapUsed - empty.heapUsed,
    retainedOverflowHeapBytes: overflow.heapUsed - empty.heapUsed,
    overflowLatencyMs: summarize(samples), closeMs,
    note: 'Default queue limits; exporter deliberately never settles. Heap snapshots follow explicit GC; RSS includes native allocation/cache.' };
}

async function paced(rate, enabled, seconds = 10) {
  const endpoint = new URL(process.env.PERFORMANCE_ENDPOINT);
  assert.equal(endpoint.hostname, '127.0.0.1', 'benchmark traffic must remain local');
  assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 60);
  const count = rate * seconds;
  const analytics = enabled ? createAnalytics({ ...options, endpoint: endpoint.href,
    writeKey: process.env.PERFORMANCE_WRITE_KEY }) : undefined;
  const latencies = new Float64Array(count);
  const lag = new Float64Array(count);
  let peakEvents = 0; let peakBytes = 0;
  const memoryBefore = collectMemory();
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const cpu = process.cpuUsage();
  const started = performance.now();
  for (let index = 0; index < count; index++) {
    const scheduled = started + index * 1000 / rate;
    const wait = scheduled - performance.now();
    if (wait > 0) await delay(wait);
    const start = performance.now();
    lag[index] = Math.max(0, start - scheduled);
    const value = analytics
      ? await analytics.observeTool('search_documents', handler, contexts[index % contexts.length]) : await handler();
    latencies[index] = performance.now() - start;
    assert.equal(value, result);
    if (analytics) {
      const stats = analytics.getStats();
      peakEvents = Math.max(peakEvents, stats.queued); peakBytes = Math.max(peakBytes, stats.queuedBytes);
    }
  }
  const producerMs = performance.now() - started;
  const flushStarted = performance.now();
  await analytics?.close();
  const flushMs = performance.now() - flushStarted;
  loop.disable();
  const elapsedMs = performance.now() - started;
  const usedCpuMs = cpuMs(cpu);
  const stats = analytics?.getStats();
  if (stats) {
    assert.equal(stats.sent, count); assert.equal(stats.dropped, 0);
    assert.ok(peakEvents <= 1000 && peakBytes <= 1_048_576);
  }
  return { enabled, requestedRate: rate, seconds, observations: count,
    startedAtUnixMs: performance.timeOrigin + started, producerEndedAtUnixMs: performance.timeOrigin + started + producerMs,
    producerMs, flushMs, elapsedMs, completedPerSecond: count * 1000 / elapsedMs,
    handlerLatencyMs: summarize(latencies), schedulingLagMs: summarize(lag), cpuMs: usedCpuMs,
    eventLoopDelayMs: { p50: loop.percentile(50) / 1e6, p95: loop.percentile(95) / 1e6, max: loop.max / 1e6,
      resolutionMs: 10 }, peakEvents, peakBytes, stats: stats ?? null, memoryBefore, memoryAfter: collectMemory() };
}

const mode = process.argv[2];
const output = mode === 'micro' ? await micro() : mode === 'queue' ? await queue()
  : mode === 'paced' ? await paced(Number(process.argv[3]), process.argv[4] === 'sdk', Number(process.argv[5] ?? 10))
  : assert.fail('Choose micro, queue, or paced');
console.log(JSON.stringify(output));
