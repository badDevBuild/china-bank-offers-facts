# Contributing

Keep the product boundary narrow: one unified bank query, no per-bank tools and
no card recommendations. Preserve official source URLs, timestamps, hashes and
fail-closed freshness/coverage behavior.

Before proposing a change, run:

```bash
pnpm test
pnpm typecheck
pnpm build
pnpm verify:public-candidate
```

Never commit raw third-party research, production evidence, credentials,
wallet material, populated environment files or private operator runbooks.
