import { copyFile, mkdir } from 'node:fs/promises';

// Keep repository SQL as the source of truth and ship it in the server package.
const destination = new URL('../dist/sql/', import.meta.url);
await mkdir(destination, { recursive: true });
for (const file of ['001-schema.sql', '002-demo-roles.sql']) {
  await copyFile(new URL(`../../../sql/${file}`, import.meta.url), new URL(file, destination));
}
