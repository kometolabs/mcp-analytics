import { readFile } from 'node:fs/promises';

// Run by the release workflow before publishing: the release tag, both package
// versions, the agent skill's version, and the changelog must agree, so `init`
// defaults to an image tag that the same release publishes and the skill names
// the SDK release it describes.
const tag = process.argv[2] ?? '';
const match = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag);
if (!match) {
  console.error('The release tag must look like v1.2.3 (or v1.2.3-rc.1).');
  process.exit(1);
}
const version = match[1];
const problems = [];
for (const name of ['sdk', 'receiver']) {
  const manifest = JSON.parse(await readFile(new URL(`../packages/${name}/package.json`, import.meta.url), 'utf8'));
  if (manifest.version !== version) problems.push(`packages/${name} is ${manifest.version}`);
  if (manifest.publishConfig?.access !== 'public') problems.push(`packages/${name} must publish with public access`);
}
const skill = await readFile(new URL('../skills/mcp-analytics/SKILL.md', import.meta.url), 'utf8');
const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? '';
const skillVersion = /^ {2}version: "([^"]+)"$/m.exec(frontmatter)?.[1];
if (skillVersion !== version) problems.push(`skills/mcp-analytics/SKILL.md metadata.version is ${skillVersion ?? 'missing'}`);
const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
if (!new RegExp(`^## ${version.replaceAll('.', '\\.')}(\\s|$)`, 'm').test(changelog)) problems.push(`CHANGELOG.md has no "## ${version}" section`);
if (problems.length > 0) {
  console.error(`Release ${tag} does not match: ${problems.join('; ')}.`);
  process.exit(1);
}
console.log(`Release ${tag}: package versions, skill version, and changelog agree.`);
