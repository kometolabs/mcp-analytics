import { spawnSync } from 'node:child_process';

// Direct execution preserves the individual node:test diagnostics on Node 26.
for (const file of [
  'packages/sdk/test/sdk.test.mjs',
  'packages/sdk/test/otlp-protocol.test.mjs',
  'packages/sdk/test/otlp.test.mjs',
  'packages/sdk/test/mcp.test.mjs',
  'packages/sdk/test/doctor.test.mjs',
  'packages/receiver/test/postgres.test.mjs',
  'packages/receiver/test/sql.test.mjs',
  'packages/receiver/test/receiver.test.mjs',
  'packages/receiver/test/admin.test.mjs',
  'packages/receiver/test/init.test.mjs',
  'test/grafana-viewer.test.mjs',
  'test/standalone.test.mjs',
  'test/minimal-server.test.mjs',
  'test/v1-server.test.mjs',
  'test/http-server.test.mjs',
  'test/stdio-exit.test.mjs',
  'test/dashboard.test.mjs',
]) {
  const result = spawnSync(process.execPath, [file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
