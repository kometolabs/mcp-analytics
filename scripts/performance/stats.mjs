export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  return sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * (position - lower);
}

export function summarize(values) {
  return { samples: values.length, min: Math.min(...values), p50: percentile(values, 0.5),
    p95: percentile(values, 0.95), p99: percentile(values, 0.99), max: Math.max(...values) };
}

export function cpuMs(before) {
  const delta = process.cpuUsage(before);
  return (delta.user + delta.system) / 1000;
}
