# `verify-package-release-ages`

Verifies that every npm (`registry.npmjs.org`) and JSR (`npm.jsr.io`) package in
a lockfile was published at least `days` ago before `npm ci` runs.

- Rejects non-registry dependency URLs, non-SemVer versions, and tarballs whose
  filename or package name does not match the declared version.
- Supports npm workspaces (skips local link targets while verifying their nested
  dependencies) and unresolved package aliases (`entry.name`).
- Honors `min-release-age-exclude` patterns from `.npmrc`.
- Enforces time-bounded emergency exceptions (`.npm-release-age-exceptions.json`)
  and fails on expired, duplicate, invalid, or unused exceptions.
- Falls back to tarball `HEAD` `Last-Modified` timestamps if a full registry
  packument request fails (conservative: tarball dates are at or after
  publication).
- Runs with zero npm dependencies using Node.js built-ins so it executes safely
  before `npm ci`.

## Usage

Run after `actions/setup-node` (Node 20+) and before `npm ci`. Pin to an
immutable 40-character commit SHA:

```yaml
- name: Validate package release ages
  uses: dusk-network/.github/actions/verify-package-release-ages@<full_commit_sha>
  with:
    days: "0.5"
```

Checking a secondary lockfile with its own exceptions file:

```yaml
- name: Validate deploy package release ages
  uses: dusk-network/.github/actions/verify-package-release-ages@<full_commit_sha>
  with:
    days: "0.5"
    lockfile: deploy/package-lock.json
    exceptions: deploy/.npm-release-age-exceptions.json
```
