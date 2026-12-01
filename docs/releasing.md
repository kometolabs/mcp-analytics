# Releasing

Releases are started by hand; pushing a tag publishes nothing. Run
`.github/workflows/release.yml` from the Actions tab on a `v*` tag: it verifies
the tag and runs the tests (including the `init` deployment check), then waits
for your approval of the `release` environment before it publishes both npm
packages with provenance and pushes the multi-arch receiver image to GHCR.
`.github/workflows/ci.yml` runs the same tests, plus the demo and full
deployment checks, on every push to `main` and on pull requests.

## One-time setup (owner accounts)

1. **GitHub:** push this repository to `github.com/kometolabs/mcp-analytics`
   (the package metadata, the skill install command, and the troubleshooting
   links point there). It must be public for npm provenance.
2. **npm organization:** create the `kometolabs` organization on npmjs.com
   (free for public packages). The `@kometolabs` scope was unclaimed on
   2026-11-30.
3. **First npm publish:** npm configures trusted publishers per package, so
   the packages must exist first. Either publish 0.1.0 once by hand from the
   packed tarballs (`npm publish <tgz> --access public`, SDK first), or add a
   short-lived granular `NPM_TOKEN` secret (publish rights on `@kometolabs/*`)
   and let the release workflow do it.
4. **Trusted publishing:** for both `@kometolabs/mcp-analytics` and
   `@kometolabs/mcp-analytics-receiver`, add a GitHub Actions trusted publisher
   on npmjs.com: organization `kometolabs`, repository `mcp-analytics`,
   workflow `release.yml`, environment `release`. Then delete `NPM_TOKEN`. From
   then on, publishing uses OIDC (npm 11.5.1+, Node 22.14+; the workflow uses
   Node 26), and provenance is generated automatically.
5. **GHCR:** the first release creates
   `ghcr.io/kometolabs/mcp-analytics-receiver` with the workflow's
   `GITHUB_TOKEN`. Afterwards, make the package public under the organization's
   Packages settings and link it to the repository, so `docker compose pull`
   works without a login.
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
3. Commit, then tag and push: `git tag v0.1.0 && git push origin main v0.1.0`.
   `scripts/check-release.mjs` refuses a tag that does not match the three
   versions and the changelog.
4. In the Actions tab, open **Release**, choose **Run workflow**, and pick the
   tag under "Use workflow from". The workflow refuses to run on a branch.
   When the tests pass, approve the `release` environment once; npm and the
   image publish together.

A prerelease tag (`v0.2.0-rc.1`) publishes to the npm `next` dist-tag and skips
the floating image tags; a normal tag updates `latest` on npm, and `latest` plus
`<major>.<minor>` on GHCR.

## After publishing

- `npm view @kometolabs/mcp-analytics` shows the provenance badge, and
  `npm audit signatures` verifies it.
- `npx @kometolabs/mcp-analytics-receiver@<version> init /tmp/try && cd /tmp/try && docker compose up -d`
  pulls the new image (the end-to-end path `pnpm test:init` checks locally).
