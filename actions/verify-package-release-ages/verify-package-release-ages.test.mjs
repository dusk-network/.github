import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  collectRegistryPackages,
  isExactSemVer,
  JSR_ORIGIN,
  packageNameFromPath,
  parseArguments,
  patternToRegExp,
  readExceptions,
  readExemptions,
  readNpmrcConfig,
  REGISTRY_ORIGIN,
  registryPackageFromResolvedUrl,
  run,
} from "./verify-package-release-ages.mjs";

const SCRIPT = fileURLToPath(
  new URL("./verify-package-release-ages.mjs", import.meta.url),
);
const NOW = Date.parse("2026-12-08T00:00:00.000Z");
const OLD_ISO = "2026-11-01T00:00:00.000Z";
const YOUNG_ISO = "2026-12-07T20:00:00.000Z";
const FUTURE_ISO = "2026-12-20T00:00:00.000Z";
const PAST_ISO = "2026-12-01T00:00:00.000Z";

const createdDirs = [];
const noWait = async () => {};

const makeFixtureDir = async ({
  exceptions = { exceptions: [] },
  lockfile = { lockfileVersion: 3, packages: { "": {} } },
  npmrc = "",
} = {}) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "release-age-test-"));
  createdDirs.push(dir);
  await fs.writeFile(
    path.join(dir, "package-lock.json"),
    JSON.stringify(lockfile, null, 2),
  );
  await fs.writeFile(
    path.join(dir, ".npm-release-age-exceptions.json"),
    JSON.stringify(exceptions, null, 2),
  );
  await fs.writeFile(path.join(dir, ".npmrc"), npmrc);
  return dir;
};

const jsonResponse = (body, status = 200) => ({
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => body,
  ok: status >= 200 && status < 300,
  status,
});

const headResponse = (lastModified, status = 200) => ({
  headers: new Headers(
    lastModified ? { "last-modified": lastModified } : {},
  ),
  ok: status >= 200 && status < 300,
  status,
});

afterEach(async () => {
  for (const dir of createdDirs.splice(0)) {
    await fs.rm(dir, { force: true, recursive: true });
  }
});

describe("parseArguments", () => {
  it("parses valid options and applies defaults", () => {
    assert.deepEqual(parseArguments(["--days", "0.5"]), {
      concurrency: 16,
      days: 0.5,
      exceptions: ".npm-release-age-exceptions.json",
      lockfile: "package-lock.json",
      npmrc: ".npmrc",
    });

    assert.deepEqual(
      parseArguments([
        "--days",
        "7",
        "--lockfile",
        "deploy/package-lock.json",
        "--exceptions",
        "deploy/.npm-release-age-exceptions.json",
        "--npmrc",
        "custom/.npmrc",
        "--concurrency",
        "4",
      ]),
      {
        concurrency: 4,
        days: 7,
        exceptions: "deploy/.npm-release-age-exceptions.json",
        lockfile: "deploy/package-lock.json",
        npmrc: "custom/.npmrc",
      },
    );
  });

  it("rejects invalid, empty, or unknown arguments", () => {
    assert.throws(() => parseArguments([]), /--days must be a positive number/);
    assert.throws(
      () => parseArguments(["--days", "0"]),
      /--days must be a positive number/,
    );
    assert.throws(
      () => parseArguments(["--days", "-1"]),
      /--days must be a positive number/,
    );
    assert.throws(
      () => parseArguments(["--days", "0.5", "--concurrency", "1.5"]),
      /--concurrency must be a positive integer/,
    );
    assert.throws(
      () => parseArguments(["--days", "0.5", "--lockfile", ""]),
      /Missing value for --lockfile/,
    );
    assert.throws(
      () => parseArguments(["--days", "0.5", "--unknown", "x"]),
      /Unknown argument: --unknown/,
    );
  });
});

describe("readExemptions & readNpmrcConfig & patternToRegExp", () => {
  it("extracts array, scalar, and comma-separated exclusions while stripping inline comments", async () => {
    const dir = await makeFixtureDir({
      npmrc: [
        "# comment",
        "; semicolon comment",
        "min-release-age=0.5",
        "min-release-age-exclude = overridden-pkg",
        "min-release-age-exclude = exact-pkg # trailing comment, evil-pkg",
        "min-release-age-exclude[]=@dusk-network/* # examples, lodash",
        "min-release-age-exclude[]=@jsr/dusk__*, @duskit/* ; another comment, react",
        "@jsr:registry=https://npm.jsr.io # inline comment",
      ].join("\n"),
    });

    const config = await readNpmrcConfig(path.join(dir, ".npmrc"));
    assert.deepEqual(config.exemptions, [
      "exact-pkg",
      "@dusk-network/*",
      "@jsr/dusk__*",
      "@duskit/*",
    ]);
    assert.equal(config.defaultRegistry, REGISTRY_ORIGIN);
    assert.equal(config.scopedRegistries.get("@jsr"), JSR_ORIGIN);
    assert.deepEqual(
      await readExemptions(path.join(dir, ".npmrc")),
      config.exemptions,
    );

    const regexes = config.exemptions.map(patternToRegExp);
    assert.equal(regexes[0].test("exact-pkg"), true);
    assert.equal(regexes[0].test("exact-pkg-extra"), false);
    assert.equal(regexes[1].test("@dusk-network/app-core"), true);
    assert.equal(regexes[1].test("@dusk-network/a/b"), false);
    assert.equal(regexes[1].test("evil@dusk-network/app-core"), false);
    assert.equal(regexes[2].test("@jsr/dusk__w3sper"), true);
    assert.equal(regexes[2].test("@jsr/other__w3sper"), false);
    assert.equal(
      regexes.some((re) => re.test("lodash") || re.test("react") || re.test("evil-pkg")),
      false,
    );
  });

  it("fails closed on .npmrc INI sections, quoted/escaped keys or values, env-var expansion, and bare lines", async () => {
    const invalidConfigs = [
      ["[unused]\nmin-release-age-exclude[]=fresh\n", /Unsupported \.npmrc section header/],
      ['"registry"=https://private.example\n', /Unsupported \.npmrc key/],
      ["'@jsr:registry'=https://evil.example\n", /Unsupported \.npmrc key/],
      ["reg\\istry=https://evil.example\n", /Unsupported \.npmrc key/],
      ["registry=${EVIL_REGISTRY}\n", /Unsupported \.npmrc environment variable expansion/],
      ['min-release-age-exclude[]="f\\resh"\n', /Unsupported \.npmrc quotes or escapes/],
      ["min-release-age-exclude[]='fresh'\n", /Unsupported \.npmrc quotes or escapes/],
      ["registry=https://regi\\stry.npmjs.org\n", /Unsupported \.npmrc quotes or escapes/],
      ["min-release-age-exclude[]=fres\\*\n", /Unsupported \.npmrc quotes or escapes/],
      ["bare-flag-without-equals\n", /Unsupported \.npmrc syntax without '='/],
      ["min-release-age-exclude[]=foo\\\n", /Unsupported \.npmrc quotes or escapes/],
    ];

    for (const [npmrc, pattern] of invalidConfigs) {
      const dir = await makeFixtureDir({ npmrc });
      await assert.rejects(
        () => readNpmrcConfig(path.join(dir, ".npmrc")),
        pattern,
      );
    }
  });
});

describe("registryPackageFromResolvedUrl & collectRegistryPackages", () => {
  it("parses npm and JSR resolved URLs and rejects non-registry or malformed sources", () => {
    assert.deepEqual(
      registryPackageFromResolvedUrl(
        "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
        "node_modules/lodash",
      ),
      { name: "lodash", origin: REGISTRY_ORIGIN },
    );

    assert.deepEqual(
      registryPackageFromResolvedUrl(
        "https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz",
        "node_modules/alias",
      ),
      { name: "@scope/pkg", origin: REGISTRY_ORIGIN },
    );

    assert.deepEqual(
      registryPackageFromResolvedUrl(
        "https://npm.jsr.io/~/11/@jsr/dusk__w3sper/1.7.0-rc.0.tgz",
        "node_modules/@dusk/w3sper",
      ),
      { name: "@jsr/dusk__w3sper", origin: JSR_ORIGIN },
    );

    assert.throws(
      () =>
        registryPackageFromResolvedUrl(
          "https://evil.example/pkg/-/pkg-1.0.0.tgz",
          "node_modules/pkg",
        ),
      /Non-registry dependency/,
    );
    assert.throws(
      () =>
        registryPackageFromResolvedUrl(
          "http://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
          "node_modules/pkg",
        ),
      /Non-registry dependency/,
    );
    assert.throws(
      () =>
        registryPackageFromResolvedUrl(
          "https://registry.npmjs.org/pkg/pkg-1.0.0.tgz",
          "node_modules/pkg",
        ),
      /Unsupported resolved source/,
    );
    assert.throws(
      () =>
        registryPackageFromResolvedUrl(
          "https://registry.npmjs.org/@scope/..%2Fevil/-/x.tgz",
          "node_modules/pkg",
        ),
      /Unsupported resolved source/,
    );
    assert.throws(
      () =>
        registryPackageFromResolvedUrl(
          "https://user:pass@registry.npmjs.org/pkg/-/pkg-1.0.0.tgz",
          "node_modules/pkg",
        ),
      /Unsupported resolved source/,
    );
    assert.throws(
      () =>
        registryPackageFromResolvedUrl(
          "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz?foo=bar",
          "node_modules/pkg",
        ),
      /Unsupported resolved source/,
    );
    assert.throws(
      () =>
        registryPackageFromResolvedUrl(
          "https://registry.npmjs.org/pkg/-/nested/pkg-1.0.0.tgz",
          "node_modules/pkg",
        ),
      /Unsupported resolved source/,
    );
  });

  it("collects entries, applies exemptions, and keeps origins & tarballs isolated", () => {
    const { entryCount, exemptCount, packages } = collectRegistryPackages(
      {
        packages: {
          "": { name: "app" },
          "node_modules/linked": { link: true, resolved: "packages/linked" },
          "node_modules/@dusk-network/app-core": {
            resolved:
              "https://registry.npmjs.org/@dusk-network/app-core/-/app-core-0.20.0.tgz",
            version: "0.20.0",
          },
          "node_modules/foo": {
            resolved: "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz",
            version: "1.0.0",
          },
          "node_modules/bar/node_modules/foo": {
            version: "1.0.0",
          },
        },
      },
      [patternToRegExp("@dusk-network/*")],
    );

    assert.equal(exemptCount, 1);
    assert.equal(entryCount, 2);
    assert.equal(packages.size, 1);

    const record = packages.get(`${REGISTRY_ORIGIN}\0foo`).versions.get("1.0.0");
    assert.equal(record.hasMissingResolved, true);
    assert.deepEqual([...record.tarballs], [
      "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz",
    ]);
  });

  it("rejects non-SemVer versions such as 'created' or ranges", () => {
    assert.equal(isExactSemVer("1.2.3"), true);
    assert.equal(isExactSemVer("1.2.3-rc.0"), true);
    assert.equal(isExactSemVer("created"), false);
    assert.equal(isExactSemVer("modified"), false);
    assert.equal(isExactSemVer("^1.2.3"), false);

    for (const badVersion of ["created", "modified", "^1.0.0", "latest"]) {
      assert.throws(
        () =>
          collectRegistryPackages(
            {
              packages: {
                "": {},
                "node_modules/foo": {
                  resolved: "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz",
                  version: badVersion,
                },
              },
            },
            [],
          ),
        /Lockfile entry has no exact version: node_modules\/foo/,
      );
    }
  });

  it("rejects tarballs that do not match the declared version or package name (npm and JSR)", () => {
    assert.throws(
      () =>
        collectRegistryPackages(
          {
            packages: {
              "": {},
              "node_modules/foo": {
                resolved: "https://registry.npmjs.org/foo/-/foo-2.0.0.tgz",
                version: "1.0.0",
              },
            },
          },
          [],
        ),
      /Resolved tarball does not match declared version foo@1\.0\.0/,
    );

    assert.throws(
      () =>
        collectRegistryPackages(
          {
            packages: {
              "": {},
              "node_modules/@dusk/w3sper": {
                resolved:
                  "https://npm.jsr.io/~/11/@jsr/dusk__w3sper/2.0.0.tgz",
                version: "1.0.0",
              },
            },
          },
          [],
        ),
      /Resolved tarball does not match declared version @jsr\/dusk__w3sper@1\.0\.0/,
    );

    assert.throws(
      () =>
        collectRegistryPackages(
          {
            packages: {
              "": {},
              "node_modules/alias": {
                name: "other-pkg",
                resolved: "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz",
                version: "1.0.0",
              },
            },
          },
          [],
        ),
      /Declared package name other-pkg does not match resolved package foo/,
    );
  });

  it("skips local workspace link targets while still verifying their nested dependencies and blocking bypass links", () => {
    const { entryCount, packages } = collectRegistryPackages(
      {
        packages: {
          "": { name: "monorepo", workspaces: ["packages/*"] },
          "node_modules/@org/ui": { link: true, resolved: "packages/ui" },
          "packages/ui": { name: "@org/ui", version: "0.1.0" },
          "packages/ui/node_modules/lodash": {
            resolved:
              "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
            version: "4.17.21",
          },
        },
      },
      [],
    );

    assert.equal(entryCount, 1);
    assert.equal(packages.size, 1);
    assert.ok(packages.has(`${REGISTRY_ORIGIN}\0lodash`));

    // A spoofed link pointing into node_modules/ must not skip real dependencies.
    assert.throws(
      () =>
        collectRegistryPackages(
          {
            packages: {
              "": {},
              "node_modules/bypass": {
                link: true,
                resolved: "node_modules/evil",
              },
              "node_modules/evil": { version: "1.0.0" },
            },
          },
          [],
        ),
      /Unsupported link target/,
    );

    // A workspace target entry that carries a resolved URL or integrity must not be skipped.
    assert.throws(
      () =>
        collectRegistryPackages(
          {
            packages: {
              "": {},
              "node_modules/@org/ui": { link: true, resolved: "packages/ui" },
              "packages/ui": {
                integrity: "sha512-fake",
                version: "1.0.0",
              },
            },
          },
          [],
        ),
      /Cannot derive a package name from lockfile path: packages\/ui/,
    );
  });

  it("uses entry.name for unresolved aliases and rejects invalid declared names", () => {
    const { entryCount, packages } = collectRegistryPackages(
      {
        packages: {
          "": {},
          "node_modules/string-width-cjs": {
            name: "string-width",
            version: "4.2.3",
          },
        },
      },
      [],
    );

    assert.equal(entryCount, 1);
    assert.ok(packages.has(`${REGISTRY_ORIGIN}\0string-width`));
    assert.equal(packages.has(`${REGISTRY_ORIGIN}\0string-width-cjs`), false);

    assert.equal(
      packageNameFromPath("node_modules/@team-node_modules/pkg"),
      "@team-node_modules/pkg",
    );
    assert.equal(
      packageNameFromPath("packages/ui/node_modules/foo/node_modules/@scope/bar"),
      "@scope/bar",
    );
    assert.throws(
      () => packageNameFromPath("foo-node_modules/pkg"),
      /Cannot derive a package name from lockfile path/,
    );
    assert.throws(
      () => packageNameFromPath("node_modules/pkg/extra"),
      /Cannot derive a valid package name from lockfile path/,
    );

    assert.throws(
      () =>
        collectRegistryPackages(
          {
            packages: {
              "": {},
              "node_modules/bad-alias": {
                name: "../escape",
                version: "1.0.0",
              },
            },
          },
          [],
        ),
      /Invalid declared package name/,
    );
  });

  it("uses configured .npmrc scoped/default registries for unresolved entries and rejects untrusted ones", () => {
    const { packages } = collectRegistryPackages(
      {
        packages: {
          "": {},
          "node_modules/@dusk/w3sper": {
            name: "@jsr/dusk__w3sper",
            version: "1.7.0-rc.0",
          },
        },
      },
      [],
      {
        defaultRegistry: REGISTRY_ORIGIN,
        scopedRegistries: new Map([["@jsr", JSR_ORIGIN]]),
      },
    );

    assert.equal(packages.size, 1);
    assert.ok(packages.has(`${JSR_ORIGIN}\0@jsr/dusk__w3sper`));
    assert.equal(packages.has(`${REGISTRY_ORIGIN}\0@jsr/dusk__w3sper`), false);

    assert.throws(
      () =>
        collectRegistryPackages(
          {
            packages: {
              "": {},
              "node_modules/@private/pkg": {
                version: "1.0.0",
              },
            },
          },
          [],
          {
            defaultRegistry: REGISTRY_ORIGIN,
            scopedRegistries: new Map([["@private", "https://evil.example"]]),
          },
        ),
      /Non-registry dependency/,
    );

    // Resolved npm entries must also fail closed when .npmrc redirects installs
    // to another registry (e.g. npm's default replace-registry-host=npmjs).
    assert.throws(
      () =>
        collectRegistryPackages(
          {
            packages: {
              "": {},
              "node_modules/lodash": {
                resolved:
                  "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
                version: "4.17.21",
              },
            },
          },
          [],
          {
            defaultRegistry: "https://private.example",
            scopedRegistries: new Map(),
          },
        ),
      /Non-registry dependency/,
    );

    assert.throws(
      () =>
        collectRegistryPackages(
          {
            packages: {
              "": {},
              "node_modules/@jsr/dusk__w3sper": {
                resolved:
                  "https://registry.npmjs.org/@jsr/dusk__w3sper/-/dusk__w3sper-1.0.0.tgz",
                version: "1.0.0",
              },
            },
          },
          [],
          {
            defaultRegistry: REGISTRY_ORIGIN,
            scopedRegistries: new Map([["@jsr", JSR_ORIGIN]]),
          },
        ),
      /Resolved registry https:\/\/registry\.npmjs\.org does not match configured registry https:\/\/npm\.jsr\.io/,
    );
  });
});

describe("readExceptions", () => {
  it("rejects expired, duplicate, and malformed exceptions", async () => {
    const expiredDir = await makeFixtureDir({
      exceptions: {
        exceptions: [
          {
            expires: PAST_ISO,
            package: "pkg",
            reason: "CVE fix",
            version: "1.0.0",
          },
        ],
      },
    });
    await assert.rejects(
      () =>
        readExceptions(
          path.join(expiredDir, ".npm-release-age-exceptions.json"),
          NOW,
        ),
      /Expired release-age exception: pkg@1\.0\.0/,
    );

    const dupDir = await makeFixtureDir({
      exceptions: {
        exceptions: [
          { expires: FUTURE_ISO, package: "pkg", reason: "r1", version: "1.0.0" },
          { expires: FUTURE_ISO, package: "pkg", reason: "r2", version: "1.0.0" },
        ],
      },
    });
    await assert.rejects(
      () =>
        readExceptions(
          path.join(dupDir, ".npm-release-age-exceptions.json"),
          NOW,
        ),
      /Duplicate release-age exception: pkg@1\.0\.0/,
    );

    const nullDir = await makeFixtureDir({
      exceptions: { exceptions: [null] },
    });
    await assert.rejects(
      () =>
        readExceptions(
          path.join(nullDir, ".npm-release-age-exceptions.json"),
          NOW,
        ),
      /Invalid release-age exception/,
    );
  });
});

describe("run (end-to-end verification)", () => {
  it("passes for mature npm + JSR packages and honors .npmrc exemptions", async () => {
    const dir = await makeFixtureDir({
      lockfile: {
        packages: {
          "": {},
          "node_modules/@dusk-network/app-core": {
            resolved:
              "https://registry.npmjs.org/@dusk-network/app-core/-/app-core-0.20.0.tgz",
            version: "0.20.0",
          },
          "node_modules/@dusk/w3sper": {
            resolved:
              "https://npm.jsr.io/~/11/@jsr/dusk__w3sper/1.7.0-rc.0.tgz",
            version: "1.7.0-rc.0",
          },
          "node_modules/vite": {
            resolved: "https://registry.npmjs.org/vite/-/vite-8.3.5.tgz",
            version: "8.3.5",
          },
        },
      },
      npmrc: [
        "min-release-age-exclude[]=@dusk-network/*",
        "@jsr:registry=https://npm.jsr.io",
      ].join("\n"),
    });

    const fetched = [];
    const logs = [];
    const fetchImpl = async (url) => {
      fetched.push(url);
      if (url === `${REGISTRY_ORIGIN}/vite`) {
        return jsonResponse({ time: { "8.3.5": OLD_ISO } });
      }
      if (url === `${JSR_ORIGIN}/${encodeURIComponent("@jsr/dusk__w3sper")}`) {
        return jsonResponse({ time: { "1.7.0-rc.0": OLD_ISO } });
      }
      return jsonResponse({}, 404);
    };

    await run(
      [
        "--days",
        "0.5",
        "--lockfile",
        path.join(dir, "package-lock.json"),
        "--exceptions",
        path.join(dir, ".npm-release-age-exceptions.json"),
        "--npmrc",
        path.join(dir, ".npmrc"),
      ],
      { fetchImpl, log: (msg) => logs.push(msg), now: NOW, wait: noWait },
    );

    assert.equal(fetched.length, 2);
    assert.match(logs[0], /Verified 2 lockfile entries across 2 registry packages/);
    assert.match(logs[0], /1 entries of @dusk-network\/\*/);
  });

  it("rejects young packages unless covered by an active exception, and rejects unused exceptions", async () => {
    const lockfile = {
      packages: {
        "": {},
        "node_modules/fresh": {
          resolved: "https://registry.npmjs.org/fresh/-/fresh-2.0.0.tgz",
          version: "2.0.0",
        },
      },
    };
    const fetchImpl = async () => jsonResponse({ time: { "2.0.0": YOUNG_ISO } });

    const noExcDir = await makeFixtureDir({ lockfile });
    await assert.rejects(
      () =>
        run(
          [
            "--days",
            "0.5",
            "--lockfile",
            path.join(noExcDir, "package-lock.json"),
            "--exceptions",
            path.join(noExcDir, ".npm-release-age-exceptions.json"),
            "--npmrc",
            path.join(noExcDir, ".npmrc"),
          ],
          { fetchImpl, log: () => {}, now: NOW, wait: noWait },
        ),
      /fresh@2\.0\.0: published 2026-12-07T20:00:00\.000Z/,
    );

    const withExcDir = await makeFixtureDir({
      exceptions: {
        exceptions: [
          {
            expires: FUTURE_ISO,
            package: "fresh",
            reason: "Urgent security patch",
            version: "2.0.0",
          },
        ],
      },
      lockfile,
    });
    await run(
      [
        "--days",
        "0.5",
        "--lockfile",
        path.join(withExcDir, "package-lock.json"),
        "--exceptions",
        path.join(withExcDir, ".npm-release-age-exceptions.json"),
        "--npmrc",
        path.join(withExcDir, ".npmrc"),
      ],
      { fetchImpl, log: () => {}, now: NOW, wait: noWait },
    );

    // Same exception must fail once the package is old enough.
    await assert.rejects(
      () =>
        run(
          [
            "--days",
            "0.5",
            "--lockfile",
            path.join(withExcDir, "package-lock.json"),
            "--exceptions",
            path.join(withExcDir, ".npm-release-age-exceptions.json"),
            "--npmrc",
            path.join(withExcDir, ".npmrc"),
          ],
          {
            fetchImpl: async () => jsonResponse({ time: { "2.0.0": OLD_ISO } }),
            log: () => {},
            now: NOW,
            wait: noWait,
          },
        ),
      /fresh@2\.0\.0: exception is unused and must be removed/,
    );
  });

  it("retries transient 5xx errors and fails fast on 404 without wasted retries", async () => {
    const dir = await makeFixtureDir({
      lockfile: {
        packages: {
          "": {},
          "node_modules/flaky": {
            resolved: "https://registry.npmjs.org/flaky/-/flaky-1.0.0.tgz",
            version: "1.0.0",
          },
        },
      },
    });

    let attempts = 0;
    await run(
      [
        "--days",
        "0.5",
        "--lockfile",
        path.join(dir, "package-lock.json"),
        "--exceptions",
        path.join(dir, ".npm-release-age-exceptions.json"),
        "--npmrc",
        path.join(dir, ".npmrc"),
      ],
      {
        fetchImpl: async () => {
          attempts += 1;
          return attempts < 3
            ? jsonResponse({}, 503)
            : jsonResponse({ time: { "1.0.0": OLD_ISO } });
        },
        log: () => {},
        now: NOW,
        wait: noWait,
      },
    );
    assert.equal(attempts, 3);

    // 404 on metadata and 404 on tarball must each happen once, not 3 times.
    const calls = [];
    await assert.rejects(
      () =>
        run(
          [
            "--days",
            "0.5",
            "--lockfile",
            path.join(dir, "package-lock.json"),
            "--exceptions",
            path.join(dir, ".npm-release-age-exceptions.json"),
            "--npmrc",
            path.join(dir, ".npmrc"),
          ],
          {
            fetchImpl: async (url, init) => {
              calls.push(`${init?.method ?? "GET"} ${url}`);
              return init?.method === "HEAD"
                ? headResponse(null, 404)
                : jsonResponse({}, 404);
            },
            log: () => {},
            now: NOW,
            wait: noWait,
          },
        ),
      /HTTP 404/,
    );
    assert.deepEqual(calls, [
      `GET ${REGISTRY_ORIGIN}/flaky`,
      `HEAD ${REGISTRY_ORIGIN}/flaky/-/flaky-1.0.0.tgz`,
    ]);
  });

  it("falls back to tarball Last-Modified conservatively and refuses fallback if resolved is missing", async () => {
    const tarballUrl = "https://registry.npmjs.org/huge/-/huge-1.0.0.tgz";
    const dir = await makeFixtureDir({
      lockfile: {
        packages: {
          "": {},
          "node_modules/huge": {
            resolved: tarballUrl,
            version: "1.0.0",
          },
        },
      },
    });

    const logs = [];
    await run(
      [
        "--days",
        "0.5",
        "--lockfile",
        path.join(dir, "package-lock.json"),
        "--exceptions",
        path.join(dir, ".npm-release-age-exceptions.json"),
        "--npmrc",
        path.join(dir, ".npmrc"),
      ],
      {
        fetchImpl: async (url, init) => {
          if (init?.method === "HEAD" && url === tarballUrl) {
            return headResponse("Sun, 01 Nov 2026 00:00:00 GMT", 200);
          }
          throw new Error("socket hang up");
        },
        log: (msg) => logs.push(msg),
        now: NOW,
        wait: noWait,
      },
    );
    assert.match(logs[1], /Dated by their tarballs.*huge/);

    // Young tarball date must still fail closed.
    await assert.rejects(
      () =>
        run(
          [
            "--days",
            "0.5",
            "--lockfile",
            path.join(dir, "package-lock.json"),
            "--exceptions",
            path.join(dir, ".npm-release-age-exceptions.json"),
            "--npmrc",
            path.join(dir, ".npmrc"),
          ],
          {
            fetchImpl: async (url, init) => {
              if (init?.method === "HEAD" && url === tarballUrl) {
                return headResponse("Mon, 07 Dec 2026 20:00:00 GMT", 200);
              }
              throw new Error("socket hang up");
            },
            log: () => {},
            now: NOW,
            wait: noWait,
          },
        ),
      /huge@1\.0\.0: published 2026-12-07T20:00:00\.000Z/,
    );

    // Missing resolved on any lockfile entry for the package refuses tarball fallback.
    const noResolvedDir = await makeFixtureDir({
      lockfile: {
        packages: {
          "": {},
          "node_modules/huge": { resolved: tarballUrl, version: "1.0.0" },
          "node_modules/other/node_modules/huge": { version: "1.0.0" },
        },
      },
    });
    let headCalled = false;
    await assert.rejects(
      () =>
        run(
          [
            "--days",
            "0.5",
            "--lockfile",
            path.join(noResolvedDir, "package-lock.json"),
            "--exceptions",
            path.join(noResolvedDir, ".npm-release-age-exceptions.json"),
            "--npmrc",
            path.join(noResolvedDir, ".npmrc"),
          ],
          {
            fetchImpl: async (_url, init) => {
              if (init?.method === "HEAD") headCalled = true;
              throw new Error("socket hang up");
            },
            log: () => {},
            now: NOW,
            wait: noWait,
          },
        ),
      /huge: socket hang up/,
    );
    assert.equal(headCalled, false);
  });

  it("exits non-zero when invoked directly as a CLI with invalid flags", () => {
    assert.throws(
      () => execFileSync(process.execPath, [SCRIPT, "--days", "0"], { stdio: "pipe" }),
      (error) =>
        error.status === 1 &&
        /--days must be a positive number/.test(error.stderr.toString("utf8")),
    );
  });
});
