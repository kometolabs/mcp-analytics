import { copyFile, mkdir, rm } from 'node:fs/promises';

// Keep repository SQL and Grafana files as the source of truth and ship copies
// in the server package: SQL for migrate, deployment files for init.
const dist = new URL('../dist/', import.meta.url);
const repository = new URL('../../../', import.meta.url);
const files = [
  ['sql/001-schema.sql', 'sql/001-schema.sql'],
  ['sql/002-roles.sql', 'sql/002-roles.sql'],
  ['packages/receiver/deploy/compose.yaml', 'deploy/compose.yaml'],
  ['grafana/bootstrap-viewer.mjs', 'deploy/grafana/bootstrap-viewer.mjs'],
  ['grafana/dashboards/overview.json', 'deploy/grafana/dashboards/overview.json'],
  ['grafana/provisioning/dashboards/overview.yaml', 'deploy/grafana/provisioning/dashboards/overview.yaml'],
  ['grafana/provisioning/datasources/postgres.yaml', 'deploy/grafana/provisioning/datasources/postgres.yaml'],
];
await rm(new URL('deploy/', dist), { recursive: true, force: true });
for (const [source, target] of files) {
  const destination = new URL(target, dist);
  await mkdir(new URL('./', destination), { recursive: true });
  await copyFile(new URL(source, repository), destination);
}
