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
