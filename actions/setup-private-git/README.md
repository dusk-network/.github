# `setup-private-git`

Mints a short-lived, read-only (`contents: read`) GitHub App token scoped to an
explicit list of org repositories and writes exact per-repo git credentials into
an isolated `$RUNNER_TEMP` `GIT_CONFIG_GLOBAL` (safe on stateful `core` runners;
also exports `CARGO_NET_GIT_FETCH_WITH_CLI=true`).

```yaml
- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
  with:
    persist-credentials: false

- id: private-git
  uses: dusk-network/.github/actions/setup-private-git@<full_commit_sha>
  with:
    client-id: ${{ vars.DUSK_CI_READER_CLIENT_ID }}
    private-key: ${{ secrets.DUSK_CI_READER_PRIVATE_KEY }}
    repositories: |
      merkle-private
      piecrust-private
      plonk-private
```

Use `steps.private-git.outputs.token` (and optionally `configure-git: 'false'`)
for `actions/checkout` of sibling private repositories.
