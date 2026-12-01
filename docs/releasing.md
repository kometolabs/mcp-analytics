# Releasing

Releases are started by hand; pushing a tag publishes nothing. Run
`.github/workflows/release.yml` from the Actions tab on a `v*` tag: it verifies
the tag and runs the tests (including the `init` deployment check), then waits
for your approval of the `release` environment before it publishes both npm
packages with provenance and pushes the multi-arch receiver image to GHCR.
`.github/workflows/ci.yml` runs the same tests, plus the demo and full
deployment checks, on every push to `main` and on pull requests.

## One-time setup (owner accounts)

Done for 0.1.0 on 2026-12-01. Steps 3 to 5 apply again to any new package or
image.

1. **GitHub:** push this repository to `github.com/kometolabs/mcp-analytics`
   (the package metadata, the skill install command, and the troubleshooting
   links point there). It must be public for npm provenance, and on a free
   plan also for the tag ruleset in step 7.
2. **npm organization:** create the `kometolabs` organization on npmjs.com
   (free for public packages). The `@kometolabs` scope was unclaimed on
   2026-11-30.
3. **First npm publish:** npm configures trusted publishers per package, so
   the package must exist first. Let the release workflow publish it with a
   short-lived granular token:
   - Packages and scopes: "Read and write (publish and stage)", only the
     `@kometolabs` scope. Organizations: "No access" (organization access
     manages members and teams; it cannot publish). Tick "Bypass two-factor
     authentication". Expiry: one day.
   - Store it as a secret of the `release` environment, not of the repository:
     `gh secret set NPM_TOKEN -R kometolabs/mcp-analytics --env release`.

   Publishing by hand from the packed tarballs (`npm publish <tgz> --access
   public`, SDK first) also works, but the Release run for that version then
   fails its npm job (npm refuses to republish a version); the image job still
   publishes.
4. **Trusted publishing:** for both `@kometolabs/mcp-analytics` and
   `@kometolabs/mcp-analytics-receiver`, add a GitHub Actions trusted publisher
   on npmjs.com (package Settings > Trusted Publisher): organization
   `kometolabs`, repository `mcp-analytics`, workflow `release.yml`,
   environment `release`, with `npm publish` allowed. A new trusted publisher
   must complete a publish within 2 days or it expires. Revoke the token on
   npmjs.com and delete the `NPM_TOKEN` secret. From then on, publishing uses
   OIDC (npm 11.5.1+, Node 22.14+; the workflow uses Node 26), and provenance
   is generated automatically. After the first trusted publish, set each
   package's Settings > Publishing access to "Require two-factor
   authentication and disallow tokens".
5. **GHCR:** the first release creates
   `ghcr.io/kometolabs/mcp-analytics-receiver` with the workflow's
   `GITHUB_TOKEN`. Allow public packages in the organization settings
   (Settings > Packages > Package creation: Public), then make the package
   public in its Package settings, so `docker compose pull` works without a
   login. The image's `org.opencontainers.image.source` label links it to the
   repository. Under "Manage Actions access", lower the repository's role
   from Admin to Write; pushing images needs only Write.
6. **Environment:** both publishing jobs (`npm` and `image`) run in a GitHub
   environment named `release` (Settings > Environments). Add yourself as a
   required reviewer, and under "Deployment branches and tags" allow only the
   tag pattern `v*`, so a workflow changed on a branch cannot use the
   environment or its npm publishing rights.
7. **Tag ruleset:** add a tag ruleset for `v*` (Settings > Rules > Rulesets)
   that blocks updates and deletions. npm refuses to republish a version, but
   GHCR would overwrite the image of a moved tag.

## Each release

1. Bump `version` in `packages/sdk/package.json` and
   `packages/receiver/package.json` (they move together: `init` writes an image
   tag equal to the receiver version), and `metadata.version` in
   `skills/mcp-analytics/SKILL.md` (it names the SDK release the skill
   describes).
2. Add a `## <version>` section to `CHANGELOG.md`.
3. Commit and push, and wait for CI. Check the versions locally with
   `node scripts/check-release.mjs v<version>`, because the tag ruleset makes
   a pushed tag permanent. Then tag and push:
   `git tag v<version> && git push origin v<version>`. The release workflow
   runs the same check and refuses a tag that does not match the three
   versions and the changelog.
4. In the Actions tab, open **Release**, choose **Run workflow**, and pick the
   tag under "Use workflow from" (or run
   `gh workflow run release.yml -R kometolabs/mcp-analytics --ref v<version>`).
   The workflow refuses to run on a branch. When the tests pass, approve the
   `release` environment once; npm and the image publish together.

A prerelease tag (`v0.2.0-rc.1`) publishes to the npm `next` dist-tag and skips
the floating image tags; a normal tag updates `latest` on npm, and `latest` plus
`<major>.<minor>` on GHCR.

## After publishing

- A new version can answer 404 for about a minute while npm processes it.
- `npm view @kometolabs/mcp-analytics@<version> _npmUser` shows
  `GitHub Actions <npm-oidc-no-reply@github.com>` for a trusted publish. The
  package page on npmjs.com shows the provenance badge, and
  `npm audit signatures` in a project that installs the package verifies it.
- `npx @kometolabs/mcp-analytics-receiver@<version> init /tmp/try && cd /tmp/try && docker compose up -d`
  pulls the new image (the end-to-end path `pnpm test:init` checks locally).
