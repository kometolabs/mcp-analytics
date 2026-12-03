# Agent instructions

## Commit messages

Start every commit message with a [Conventional Commits](https://www.conventionalcommits.org/)
type prefix, then a lowercase description:

```
<type>[(<scope>)][!]: <description>
```

- **Types:** `feat` (new behavior), `fix` (bug fix), `docs`, `test`, `refactor`,
  `perf`, `build` (Dockerfile, packaging, dependencies), `ci` (workflows),
  `chore` (anything else, such as release version bumps).
- **Scopes (optional):** `sdk`, `receiver`, `grafana`, `sql`, `demo`, `skill`,
  `release`.
- **Breaking changes:** add `!` before the colon, for example
  `feat(sdk)!: rename observe options`.

Examples:

```
fix(sdk): make doctor name the rejected project
build(receiver): remove npm from the runtime image
chore(release): prepare 0.1.2
```

## GitHub releases

Every release gets a GitHub release. Once the Release workflow run for a
`v<version>` tag is green (see [docs/releasing.md](docs/releasing.md)), create
it on that tag:

```
gh release create v<version> --verify-tag --title v<version> --latest --notes-file <notes>
```

- **Notes:** the version's `CHANGELOG.md` section without its heading, one line
  per bullet, with relative links made absolute
  (`https://github.com/kometolabs/mcp-analytics/blob/v<version>/...`) and
  fixed issues named (`Fixes #1.`). Then a `---` line and the published
  artifacts:

  ```
  - npm: [`@kometolabs/mcp-analytics@<version>`](https://www.npmjs.com/package/@kometolabs/mcp-analytics/v/<version>), [`@kometolabs/mcp-analytics-receiver@<version>`](https://www.npmjs.com/package/@kometolabs/mcp-analytics-receiver/v/<version>)
  - Image: `ghcr.io/kometolabs/mcp-analytics-receiver:<version>`
  ```

- **Prereleases** (`v0.2.0-rc.1`): pass `--prerelease` instead of `--latest`.
