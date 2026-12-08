import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DAY_MS = 24 * 60 * 60 * 1000;
export const REGISTRY_ORIGIN = "https://registry.npmjs.org";
// JSR's npm registry, which .npmrc names for the @jsr scope.
export const JSR_ORIGIN = "https://npm.jsr.io";
export const DEFAULT_CONCURRENCY = 16;

const EXACT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export const isExactSemVer = (version) =>
  typeof version === "string" && EXACT_SEMVER_RE.test(version);

const isSafeLocalLinkTarget = (target) => {
  if (typeof target !== "string" || target.length === 0) {
    return false;
  }

  if (
    target.startsWith("/") ||
    target.includes("\\") ||
    target.includes("://")
  ) {
    return false;
  }

  const segments = target.split("/");

  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      segment !== "node_modules",
  );
};

const NPMRC_KEY_RE = /^[A-Za-z0-9@._:-]+(?:\[\])?$/;

const isValidPackageName = (name) => {
  if (typeof name !== "string" || name.length === 0 || /\s/.test(name)) {
    return false;
  }

  const parts = name.split("/");

  if (name.startsWith("@")) {
    return (
      parts.length === 2 &&
      parts[0].length > 1 &&
      parts[1].length > 0 &&
      parts[0] !== "@." &&
      parts[0] !== "@.." &&
      parts[1] !== "." &&
      parts[1] !== ".."
    );
  }

  return parts.length === 1 && parts[0] !== "." && parts[0] !== "..";
};

export const parseArguments = (args) => {
  const options = {
    concurrency: DEFAULT_CONCURRENCY,
    days: undefined,
    exceptions: ".npm-release-age-exceptions.json",
    lockfile: "package-lock.json",
    npmrc: ".npmrc",
  };

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];

    if (
      argument !== "--days" &&
      argument !== "--exceptions" &&
      argument !== "--lockfile" &&
      argument !== "--npmrc" &&
      argument !== "--concurrency"
    ) {
      throw new Error(`Unknown argument: ${argument}`);
    }

    if (value === undefined || value.trim() === "") {
      throw new Error(`Missing value for ${argument}`);
    }

    if (argument === "--days") {
      options.days = Number(value);
    } else if (argument === "--exceptions") {
      options.exceptions = value;
    } else if (argument === "--lockfile") {
      options.lockfile = value;
    } else if (argument === "--npmrc") {
      options.npmrc = value;
    } else if (argument === "--concurrency") {
      options.concurrency = Number(value);
    }

    index += 1;
  }

  if (!Number.isFinite(options.days) || options.days <= 0) {
    throw new Error("--days must be a positive number");
  }

  if (!Number.isInteger(options.concurrency) || options.concurrency <= 0) {
    throw new Error("--concurrency must be a positive integer");
  }

  return options;
};

const hasTrailingLineContinuation = (line) => {
  let backslashes = 0;

  for (let index = line.length - 1; index >= 0 && line[index] === "\\"; index -= 1) {
    backslashes += 1;
  }

  return backslashes % 2 === 1;
};

const parseNpmrcValue = (rawValue, file, lineNumber) => {
  if (hasTrailingLineContinuation(rawValue)) {
    throw new Error(
      `Unsupported .npmrc line continuation at ${file}:${lineNumber}`,
    );
  }

  const trimmed = rawValue.trimStart();

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    let result = "";

    for (let index = 1; index < trimmed.length; index += 1) {
      const char = trimmed[index];

      if (char === "\\" && index + 1 < trimmed.length) {
        index += 1;
        result += trimmed[index];
        continue;
      }

      if (char === quote) {
        const rest = trimmed.slice(index + 1).trimStart();

        if (rest === "" || rest.startsWith("#") || rest.startsWith(";")) {
          if (result.includes("${")) {
            throw new Error(
              `Unsupported .npmrc environment variable expansion at ${file}:${lineNumber}`,
            );
          }

          return result;
        }

        throw new Error(
          `Unsupported .npmrc trailing content after quoted value at ${file}:${lineNumber}`,
        );
      }

      result += char;
    }

    throw new Error(
      `Unsupported .npmrc unclosed quoted value at ${file}:${lineNumber}`,
    );
  }

  let result = "";

  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];

    if (char === "\\" && index + 1 < trimmed.length) {
      index += 1;
      result += trimmed[index];
      continue;
    }

    if (char === "#" || char === ";") {
      break;
    }

    result += char;
  }

  const value = result.trim();

  if (value.includes("${")) {
    throw new Error(
      `Unsupported .npmrc environment variable expansion at ${file}:${lineNumber}`,
    );
  }

  return value;
};

const splitPatterns = (value) =>
  value
    .split(",")
    .map((pattern) => pattern.trim())
    .filter(Boolean);

// Reads min-release-age-exclude patterns and registry overrides from .npmrc,
// failing closed on unsupported INI syntax (sections, quoted/escaped keys,
// bare keys, env-var interpolation, or line continuations) so verification
// cannot diverge from npm's own parser.
export const readNpmrcConfig = async (file) => {
  const text = await fs.readFile(file, "utf8");
  let exemptions = [];
  let defaultRegistry = REGISTRY_ORIGIN;
  const scopedRegistries = new Map();

  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index].trimStart();

    if (line === "" || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }

    if (line.startsWith("[")) {
      throw new Error(
        `Unsupported .npmrc section header at ${file}:${lineNumber}: ${line}`,
      );
    }

    const equalsIndex = line.indexOf("=");

    if (equalsIndex === -1) {
      throw new Error(
        `Unsupported .npmrc syntax without '=' at ${file}:${lineNumber}: ${line}`,
      );
    }

    const key = line.slice(0, equalsIndex).trim();

    if (!NPMRC_KEY_RE.test(key)) {
      throw new Error(
        `Unsupported .npmrc key at ${file}:${lineNumber}: ${key}`,
      );
    }

    const value = parseNpmrcValue(
      line.slice(equalsIndex + 1),
      file,
      lineNumber,
    );

    if (key === "min-release-age-exclude[]") {
      exemptions.push(...splitPatterns(value));
    } else if (key === "min-release-age-exclude") {
      exemptions = splitPatterns(value);
    } else if (key === "registry") {
      if (value === "") {
        throw new Error(`Empty registry value at ${file}:${lineNumber}`);
      }

      defaultRegistry = value;
    } else if (/^@[^/:]+:registry$/i.test(key)) {
      if (value === "") {
        throw new Error(`Empty ${key} value at ${file}:${lineNumber}`);
      }

      const scope = key.slice(0, key.indexOf(":")).toLowerCase();
      scopedRegistries.set(scope, value);
    }
  }

  return { defaultRegistry, exemptions, scopedRegistries };
};

// The packages .npmrc exempts from npm's own floor (min-release-age-exclude):
// ours, which we publish and take the same day. They are exempt here too.
export const readExemptions = async (file) =>
  (await readNpmrcConfig(file)).exemptions;

const validateRegistryOrigin = (raw, context) => {
  let url;

  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Unsupported configured registry for ${context}: ${raw}`);
  }

  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "" && url.pathname !== "/")
  ) {
    throw new Error(`Unsupported configured registry for ${context}: ${raw}`);
  }

  if (url.origin !== REGISTRY_ORIGIN && url.origin !== JSR_ORIGIN) {
    throw new Error(`Non-registry dependency in ${context}: ${raw}`);
  }

  return url.origin;
};

const resolveConfiguredRegistry = (name, packagePath, registries) => {
  const scope = name.startsWith("@")
    ? name.slice(0, name.indexOf("/")).toLowerCase()
    : null;
  const raw =
    (scope ? registries.scopedRegistries.get(scope) : undefined) ??
    registries.defaultRegistry;

  return validateRegistryOrigin(raw, packagePath);
};

// A pattern as npm matches it against a package name, "*" standing for any
// part of a name: "@dusk-network/*", "@jsr/dusk__*".
export const patternToRegExp = (pattern) =>
  new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^/]*")}$`,
  );

export const packageNameFromPath = (packagePath) => {
  const marker = "node_modules/";
  const markerIndex = packagePath.lastIndexOf(marker);

  if (markerIndex === -1) {
    throw new Error(
      `Cannot derive a package name from lockfile path: ${packagePath}`,
    );
  }

  const pathParts = packagePath.slice(markerIndex + marker.length).split("/");
  const name = pathParts[0].startsWith("@")
    ? pathParts.slice(0, 2).join("/")
    : pathParts[0];

  if (!isValidPackageName(name)) {
    throw new Error(
      `Cannot derive a valid package name from lockfile path: ${packagePath}`,
    );
  }

  return name;
};

// The registry a lockfile entry comes from, and its name there (an alias's
// real name): https://npm.jsr.io/~/11/@jsr/dusk__w3sper/1.6.0.tgz is
// @jsr/dusk__w3sper on JSR. When expectedVersion is supplied, the resolved
// tarball filename must match that exact version.
export const registryPackageFromResolvedUrl = (
  resolved,
  packagePath,
  expectedVersion,
) => {
  let url;

  try {
    url = new URL(resolved);
  } catch {
    throw new Error(
      `Unsupported resolved source for ${packagePath}: ${resolved}`,
    );
  }

  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      `Unsupported resolved source for ${packagePath}: ${resolved}`,
    );
  }

  if (url.origin === REGISTRY_ORIGIN) {
    const separatorIndex = url.pathname.indexOf("/-/");
    const rawTarball =
      separatorIndex === -1 ? "" : url.pathname.slice(separatorIndex + 3);

    if (
      separatorIndex <= 1 ||
      rawTarball.length === 0 ||
      rawTarball.includes("/")
    ) {
      throw new Error(
        `Unsupported resolved source for ${packagePath}: ${resolved}`,
      );
    }

    const rawName = url.pathname.slice(1, separatorIndex);
    let name;
    let tarball;

    try {
      name = decodeURIComponent(rawName);
      tarball = decodeURIComponent(rawTarball);
    } catch {
      throw new Error(
        `Unsupported resolved source for ${packagePath}: ${resolved}`,
      );
    }

    if (!isValidPackageName(name) || tarball.includes("/")) {
      throw new Error(
        `Unsupported resolved source for ${packagePath}: ${resolved}`,
      );
    }

    if (expectedVersion !== undefined) {
      const baseName = name.startsWith("@")
        ? name.slice(name.indexOf("/") + 1)
        : name;
      const expectedTarball = `${baseName}-${expectedVersion}.tgz`;

      if (tarball !== expectedTarball) {
        throw new Error(
          `Resolved tarball does not match declared version ${name}@${expectedVersion} in ${packagePath}: ${resolved}`,
        );
      }
    }

    return { name, origin: url.origin };
  }

  if (url.origin === JSR_ORIGIN) {
    const match = url.pathname.match(
      /^\/~\/\d+\/(@jsr(?:\/|%2[fF])[^/]+)\/([^/]+)$/,
    );

    if (!match) {
      throw new Error(
        `Unsupported resolved source for ${packagePath}: ${resolved}`,
      );
    }

    let name;
    let tarball;

    try {
      name = decodeURIComponent(match[1]);
      tarball = decodeURIComponent(match[2]);
    } catch {
      throw new Error(
        `Unsupported resolved source for ${packagePath}: ${resolved}`,
      );
    }

    if (!isValidPackageName(name) || tarball.includes("/")) {
      throw new Error(
        `Unsupported resolved source for ${packagePath}: ${resolved}`,
      );
    }

    if (expectedVersion !== undefined && tarball !== `${expectedVersion}.tgz`) {
      throw new Error(
        `Resolved tarball does not match declared version ${name}@${expectedVersion} in ${packagePath}: ${resolved}`,
      );
    }

    return { name, origin: url.origin };
  }

  throw new Error(`Non-registry dependency in ${packagePath}: ${resolved}`);
};

export const collectRegistryPackages = (
  lockfile,
  exemptions,
  registries = {
    defaultRegistry: REGISTRY_ORIGIN,
    scopedRegistries: new Map(),
  },
) => {
  if (
    !lockfile ||
    typeof lockfile !== "object" ||
    !lockfile.packages ||
    typeof lockfile.packages !== "object" ||
    Array.isArray(lockfile.packages)
  ) {
    throw new Error("Lockfile does not contain a packages map");
  }

  // Collect local workspace/symlink targets referenced by link entries so the
  // target directory entries themselves are skipped while their nested
  // node_modules/ dependencies are still verified.
  const localLinkTargets = new Set();

  for (const [packagePath, entry] of Object.entries(lockfile.packages)) {
    if (
      packagePath === "" ||
      !entry ||
      typeof entry !== "object" ||
      !entry.link
    ) {
      continue;
    }

    if (entry.resolved === undefined || entry.resolved === "" || entry.resolved === ".") {
      continue;
    }

    if (!isSafeLocalLinkTarget(entry.resolved)) {
      throw new Error(
        `Unsupported link target for ${packagePath}: ${entry.resolved}`,
      );
    }

    localLinkTargets.add(entry.resolved);
  }

  validateRegistryOrigin(registries.defaultRegistry, ".npmrc registry");

  for (const [scope, registry] of registries.scopedRegistries) {
    validateRegistryOrigin(registry, `.npmrc ${scope}:registry`);
  }

  const packages = new Map();
  let entryCount = 0;
  let exemptCount = 0;

  for (const [packagePath, entry] of Object.entries(lockfile.packages)) {
    if (packagePath === "") {
      continue;
    }

    if (!entry || typeof entry !== "object") {
      throw new Error(`Invalid lockfile entry: ${packagePath}`);
    }

    if (entry.link) {
      continue;
    }

    if (
      localLinkTargets.has(packagePath) &&
      !entry.resolved &&
      !entry.integrity
    ) {
      continue;
    }

    if (!isExactSemVer(entry.version)) {
      throw new Error(`Lockfile entry has no exact version: ${packagePath}`);
    }

    let name;
    let origin;

    if (entry.resolved) {
      ({ name, origin } = registryPackageFromResolvedUrl(
        entry.resolved,
        packagePath,
        entry.version,
      ));

      if (entry.name !== undefined && entry.name !== name) {
        throw new Error(
          `Declared package name ${entry.name} does not match resolved package ${name} in ${packagePath}`,
        );
      }

      const configuredOrigin = resolveConfiguredRegistry(
        name,
        packagePath,
        registries,
      );

      if (configuredOrigin !== origin) {
        throw new Error(
          `Resolved registry ${origin} does not match configured registry ${configuredOrigin} for ${name} in ${packagePath}`,
        );
      }
    } else if (entry.name !== undefined) {
      if (!isValidPackageName(entry.name)) {
        throw new Error(
          `Invalid declared package name in ${packagePath}: ${entry.name}`,
        );
      }

      name = entry.name;
      origin = resolveConfiguredRegistry(name, packagePath, registries);
    } else {
      name = packageNameFromPath(packagePath);
      origin = resolveConfiguredRegistry(name, packagePath, registries);
    }

    if (exemptions.some((pattern) => pattern.test(name))) {
      exemptCount += 1;
      continue;
    }

    const packageKey = `${origin}\0${name}`;

    if (!packages.has(packageKey)) {
      packages.set(packageKey, { name, origin, versions: new Map() });
    }

    const versions = packages.get(packageKey).versions;

    if (!versions.has(entry.version)) {
      versions.set(entry.version, {
        hasMissingResolved: false,
        tarballs: new Set(),
      });
    }

    const versionRecord = versions.get(entry.version);

    if (entry.resolved) {
      versionRecord.tarballs.add(entry.resolved);
    } else {
      versionRecord.hasMissingResolved = true;
    }

    entryCount += 1;
  }

  return { entryCount, exemptCount, packages };
};

const exceptionKey = (name, version) => JSON.stringify([name, version]);

export const readExceptions = async (file, now) => {
  const document = JSON.parse(await fs.readFile(file, "utf8"));

  if (!document || typeof document !== "object" || !Array.isArray(document.exceptions)) {
    throw new Error(`${file} must contain an exceptions array`);
  }

  const exceptions = new Map();

  for (const exception of document.exceptions) {
    if (!exception || typeof exception !== "object") {
      throw new Error(
        `Invalid release-age exception; expected package, version, reason, and expires: ${JSON.stringify(exception)}`,
      );
    }

    const { package: name, version, reason, expires } = exception;
    const expiresAt = Date.parse(expires);

    if (
      typeof name !== "string" ||
      name.trim() === "" ||
      typeof version !== "string" ||
      version.trim() === "" ||
      typeof reason !== "string" ||
      reason.trim() === "" ||
      !Number.isFinite(expiresAt)
    ) {
      throw new Error(
        `Invalid release-age exception; expected package, version, reason, and expires: ${JSON.stringify(exception)}`,
      );
    }

    if (expiresAt <= now) {
      throw new Error(`Expired release-age exception: ${name}@${version}`);
    }

    const key = exceptionKey(name, version);

    if (exceptions.has(key)) {
      throw new Error(`Duplicate release-age exception: ${name}@${version}`);
    }

    exceptions.set(key, exception);
  }

  return exceptions;
};

const defaultWait = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const fetchPackageMetadata = async (
  name,
  origin,
  { fetchImpl = fetch, wait = defaultWait } = {},
) => {
  const url = `${origin}/${encodeURIComponent(name)}`;
  let lastError;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: {
          accept: "application/json",
          "user-agent": "dusk-lockfile-release-age-check/1",
        },
        signal: AbortSignal.timeout(30_000),
      });

      if (response.ok) {
        return await response.json();
      }

      const error = new Error(
        `Registry returned HTTP ${response.status} for ${name}`,
      );

      if (response.status !== 429 && response.status < 500) {
        error.nonRetryable = true;
        throw error;
      }

      lastError = error;
    } catch (error) {
      if (error?.nonRetryable) {
        throw error;
      }

      lastError = error;
    }

    if (attempt < 2) {
      await wait(250 * 2 ** attempt);
    }
  }

  throw lastError;
};

/*
 * When a package's record won't come (@solana/assertions' is 11.8 MB, and CI
 * runners have failed to fetch it in minutes), a version's tarball still
 * tells when it was published: the registry dates it a few seconds after
 * the publication, never before, so a version can only seem younger.
 */
const fetchTarballDate = async (
  tarball,
  { fetchImpl = fetch, wait = defaultWait } = {},
) => {
  let lastError;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(tarball, {
        headers: { "user-agent": "dusk-lockfile-release-age-check/1" },
        method: "HEAD",
        signal: AbortSignal.timeout(30_000),
      });
      const lastModified = response.headers.get("last-modified");
      const parsed = lastModified ? Date.parse(lastModified) : Number.NaN;

      if (response.ok && Number.isFinite(parsed)) {
        return new Date(parsed).toISOString();
      }

      const error = new Error(
        `Registry returned no date (HTTP ${response.status}) for ${tarball}`,
      );

      if (response.status !== 429 && response.status < 500 && !response.ok) {
        error.nonRetryable = true;
        throw error;
      }

      lastError = error;
    } catch (error) {
      if (error?.nonRetryable) {
        throw error;
      }

      lastError = error;
    }

    if (attempt < 2) {
      await wait(250 * 2 ** attempt);
    }
  }

  throw lastError;
};

export const verifyReleaseAges = async ({
  concurrency,
  cutoff,
  exceptions,
  fetchImpl = fetch,
  now,
  packages,
  wait = defaultWait,
}) => {
  const queue = [...packages.values()];
  const failures = [];
  const datedByTarball = [];
  const usedExceptions = new Set();
  let queueIndex = 0;

  const worker = async () => {
    while (queueIndex < queue.length) {
      const { name, origin, versions } = queue[queueIndex];
      queueIndex += 1;

      let metadata;

      try {
        metadata = await fetchPackageMetadata(name, origin, { fetchImpl, wait });
      } catch (error) {
        const missingResolved = [...versions.values()].some(
          (record) => record.hasMissingResolved || record.tarballs.size === 0,
        );

        if (missingResolved) {
          failures.push(`${name}: ${error.message}`);
          continue;
        }

        try {
          const time = {};

          for (const [version, { tarballs }] of versions) {
            let youngestMs = -Infinity;

            for (const tarball of tarballs) {
              const iso = await fetchTarballDate(tarball, { fetchImpl, wait });
              const ms = Date.parse(iso);

              if (ms > youngestMs) {
                youngestMs = ms;
              }
            }

            time[version] = new Date(youngestMs).toISOString();
          }

          metadata = { time };
          datedByTarball.push(name);
        } catch (tarballError) {
          failures.push(
            `${name}: ${error.message}; its tarball gave no date either: ${tarballError.message}`,
          );
          continue;
        }
      }

      for (const version of versions.keys()) {
        const published =
          metadata?.time &&
          typeof metadata.time === "object" &&
          Object.hasOwn(metadata.time, version)
            ? metadata.time[version]
            : undefined;
        const publishedAt = Date.parse(published);

        if (!published || !Number.isFinite(publishedAt)) {
          failures.push(
            `${name}@${version}: registry publication timestamp is unavailable`,
          );
          continue;
        }

        if (publishedAt >= cutoff) {
          const key = exceptionKey(name, version);

          if (exceptions.has(key)) {
            usedExceptions.add(key);
            continue;
          }

          const age = ((now - publishedAt) / DAY_MS).toFixed(2);
          failures.push(
            `${name}@${version}: published ${published} (${age} days old)`,
          );
        }
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()),
  );

  for (const [key, exception] of exceptions) {
    if (!usedExceptions.has(key)) {
      failures.push(
        `${exception.package}@${exception.version}: exception is unused and must be removed`,
      );
    }
  }

  return { datedByTarball, failures };
};

export const run = async (
  argv,
  { fetchImpl = fetch, log = console.log, now = Date.now(), wait = defaultWait } = {},
) => {
  const options = parseArguments(argv);
  const cutoff = now - options.days * DAY_MS;
  const lockfile = JSON.parse(await fs.readFile(options.lockfile, "utf8"));
  const exceptions = await readExceptions(options.exceptions, now);
  const { defaultRegistry, exemptions, scopedRegistries } =
    await readNpmrcConfig(options.npmrc);
  const { entryCount, exemptCount, packages } = collectRegistryPackages(
    lockfile,
    exemptions.map(patternToRegExp),
    { defaultRegistry, scopedRegistries },
  );
  const { datedByTarball, failures } = await verifyReleaseAges({
    concurrency: options.concurrency,
    cutoff,
    exceptions,
    fetchImpl,
    now,
    packages,
    wait,
  });

  if (failures.length > 0) {
    throw new Error(
      `Package release-age verification failed (minimum ${options.days} days):\n- ${failures
        .sort()
        .join("\n- ")}`,
    );
  }

  log(
    `Verified ${entryCount} lockfile entries across ${packages.size} registry packages are at least ${options.days} days old; ${exemptCount} entries of ${exemptions.join(", ") || "no exempt packages"} (.npmrc's min-release-age-exclude) are exempt.`,
  );

  if (datedByTarball.length > 0) {
    log(
      `Dated by their tarballs, as their registry records didn't come: ${datedByTarball.sort().join(", ")}.`,
    );
  }
};

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
