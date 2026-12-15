# Contributing

Thanks for your interest in improving `@databricks-solutions/lakebase-scm-utils`, the
Lakebase SCM substrate shared by the Consort orchestration kit and the Lakebase SCM VS Code
extension.

## Development setup

```
npm install
npm run typecheck
npm run lint
npm test
npm run build
```

- **Node 20+** is required.
- `npm test` runs the Vitest suite. Tests that need a live Lakebase workspace are skipped
  unless the live-test environment is configured; the default run exercises the pure and
  local-git surface.
- `npm run lint` runs Biome (lint only; formatting is not enforced here).
- `npm run test:coverage` writes `coverage/lcov.info`.

## Pull requests

1. Branch from `main`, keep the change focused, and add tests for new behavior.
2. Keep `npm run typecheck`, `npm run lint`, and `npm test` green.
3. Describe the change and its rationale in the PR. Reference an issue when one exists.
4. The maintainers review and merge. CI (typecheck, lint, test, coverage) runs on every PR.

## Reporting bugs and requesting features

Open a GitHub issue using the templates. For anything security-sensitive, follow
[SECURITY.md](SECURITY.md) instead of filing a public issue.

## License

By contributing, you agree that your contributions are licensed under the terms in
[LICENSE.md](LICENSE.md).
