# Releasing

Releases are tag-driven: `.github/workflows/release.yml` verifies the tag,
runs the tests (including the `init` deployment check), publishes both npm
packages with provenance, and pushes the multi-arch receiver image to GHCR.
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
6. **Environment:** the `npm` job runs in a GitHub environment named `release`
   (created on first use). Add required reviewers there to approve each publish.

## Each release

1. Bump `version` in `packages/sdk/package.json` and
   `packages/receiver/package.json` (they move together: `init` writes an image
   tag equal to the receiver version).
2. Add a `## <version>` section to `CHANGELOG.md`.
3. Commit, then tag and push: `git tag v0.1.0 && git push origin main v0.1.0`.
   `scripts/check-release.mjs` refuses a tag that does not match both
   versions and the changelog.

A prerelease tag (`v0.2.0-rc.1`) publishes to the npm `next` dist-tag and skips
the floating image tags; a normal tag updates `latest` on npm, and `latest` plus
`<major>.<minor>` on GHCR.

## After publishing

- `npm view @kometolabs/mcp-analytics` shows the provenance badge, and
  `npm audit signatures` verifies it.
- `npx @kometolabs/mcp-analytics-receiver@<version> init /tmp/try && cd /tmp/try && docker compose up -d`
  pulls the new image (the end-to-end path `pnpm test:init` checks locally).
- Remove the "not on npm yet" notes from the README, the SDK README, and
  `docs/development.md`.
