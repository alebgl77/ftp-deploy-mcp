import { assertReleaseToolchain, RELEASE_NODE_VERSION, releaseToolchainVersions } from "../scripts/release-toolchain.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { MCP_DEVELOPMENT_PINS, MCP_NAME, PACKAGE_NAME, SCHEMA, PRODUCTION_PINS, validateChangelog, validateDependencies, validateMetadata, validateSourceMetadata } from "../scripts/release-gate.mjs";
import { PACKAGE_FILES, MAX_ARCHIVE_BYTES, checkArtifact, downloadRegistryArchive, integrity, validateFiles, validatePack, validatePublished, verifyPublished } from "../scripts/release-artifact.mjs";
import { assertProductionSbom, productionClosure } from "./sbom-contract.mjs";


assertReleaseToolchain();
const release = { name: PACKAGE_NAME, version: "0.2.0", mcpName: MCP_NAME };
const ref = "refs/tags/v0.2.0";
const digest = integrity(Buffer.from("reviewed tarball"));
function fixture() {
  const lockedPins = { ...PRODUCTION_PINS, ...MCP_DEVELOPMENT_PINS };
  return {
    pkg: { ...release, bin: { [PACKAGE_NAME]: "src/index.js" }, dependencies: { ...PRODUCTION_PINS }, devDependencies: { ...MCP_DEVELOPMENT_PINS } },
    lock: { name: PACKAGE_NAME, version: release.version, lockfileVersion: 3, packages: { "": { name: PACKAGE_NAME, version: release.version, dependencies: { ...PRODUCTION_PINS }, devDependencies: { ...MCP_DEVELOPMENT_PINS } }, ...Object.fromEntries(Object.entries(lockedPins).map(([name, version]) => [`node_modules/${name}`, { version, resolved: `https://registry.npmjs.org/${name}/-/fixture-${version}.tgz`, integrity: digest }])) } },
    server: { $schema: SCHEMA, name: MCP_NAME, version: release.version, description: "Release fixture", packages: [{
      registryType: "npm", registryBaseUrl: "https://registry.npmjs.org", identifier: PACKAGE_NAME,
      version: release.version, transport: { type: "stdio" },
    }] },
  };
}
function gate(data, tag = ref, runtime) {
  return validateMetadata(data.pkg, data.lock, data.server, tag, runtime);
}
function published() {
  return { ...release, dist: { integrity: digest } };
}
function verificationClock({ epoch = Date.UTC(2026, 9, 17), random = 0 } = {}) {
  let monotonic = 0;
  const sleeps = [];
  const timeouts = [];
  return {
    sleeps,
    timeouts,
    now: () => monotonic,
    wallClock: () => epoch + monotonic,
    random: () => random,
    sleep: async (ms) => { sleeps.push(ms); monotonic += ms; },
    timeoutSignal: (ms) => { timeouts.push(ms); return { timeout: ms }; },
  };
}

test("release gate accepts only coherent stable metadata and runtime", () => {
  assert.deepEqual(gate(fixture(), ref, "0.2.0"), release);
});

test("source metadata validation does not invent a publication ref", () => {
  const { pkg, lock, server } = fixture();
  assert.deepEqual(validateSourceMetadata(pkg, lock, server, release.version), release);
  assert.throws(() => validateMetadata(pkg, lock, server, undefined));
});

for (const field of ["optionalDependencies", "peerDependencies", "peerDependenciesMeta", "bundledDependencies", "bundleDependencies", "overrides", "workspaces"]) {
  for (const value of [null, {}, [], ""]) test(`root policy rejects presence of ${field}=${JSON.stringify(value)}`, () => {
    for (const location of ["manifest", "lock"]) {
      const { pkg, lock } = fixture();
      (location === "manifest" ? pkg : lock.packages[""])[field] = value;
      assert.throws(() => validateDependencies(pkg, lock));
    }
  });
}
for (const hook of ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare", "prepublishOnly", "prepack", "postpack", "publish", "postpublish"]) {
  test(`root policy rejects ${hook} even when empty`, () => {
    for (const location of ["manifest", "lock"]) {
      const { pkg, lock } = fixture();
      (location === "manifest" ? pkg : lock.packages[""]).scripts = { [hook]: "" };
      assert.throws(() => validateDependencies(pkg, lock));
    }
  });
}
for (const resolved of ["http://registry.npmjs.org/a.tgz", "https://other.invalid/a.tgz", "https://registry.npmjs.org.evil.invalid/a.tgz", "https://user:secret@registry.npmjs.org/a.tgz", "https://@registry.npmjs.org/a.tgz", "https://registry.npmjs.org/a.tgz?query", "https://registry.npmjs.org/a.tgz#fragment", "https://registry.npmjs.org/a.tgz?", "https://registry.npmjs.org/a.tgz#", "file:../local", "git+https://github.com/example/repo", null]) {
  test(`lock policy rejects unsafe resolution ${JSON.stringify(resolved)}`, () => {
    const { pkg, lock } = fixture();
    lock.packages["node_modules/basic-ftp"].resolved = resolved;
    assert.throws(() => validateDependencies(pkg, lock));
  });
}
for (const [key, value] of [["integrity", null], ["integrity", "sha1-invalid"], ["integrity", "sha512-invalid"], ["version", "^6.2.3"], ["link", false]]) {
  test(`lock policy rejects invalid ${key}=${value}`, () => {
    const { pkg, lock } = fixture();
    lock.packages["node_modules/basic-ftp"][key] = value;
    assert.throws(() => validateDependencies(pkg, lock));
  });
}
test("root policy preserves legitimate transitive flags and ordinary named scripts", () => {
  const { pkg, lock } = fixture();
  pkg.scripts = { test: "node --test", setup: "node setup.js" };
  Object.assign(lock.packages["node_modules/basic-ftp"], { peer: true, optional: true, hasInstallScript: true, peerDependencies: { other: "^1" }, peerDependenciesMeta: { other: { optional: true } } });
  validateDependencies(pkg, lock);
});

for (const tag of [undefined, "", "refs/heads/main", "refs/heads/v0.2.0", "refs/tags/0.2.0", "refs/tags/v0.1.0", "refs/tags/v0.2.0-rc.1", "refs/tags/v0.2.0\n"]) {
  test(`release gate rejects non-matching ref ${JSON.stringify(tag)}`, () => {
    const data = fixture();
    assert.throws(() => validateMetadata(data.pkg, data.lock, data.server, tag));
  });
}
for (const version of [undefined, 2, "", "v0.2.0", "01.2.0", "0.2", "0.2.0-rc.1", "0.2.0+build", "0.2.0\n"]) {
  test(`release gate rejects non-stable version ${JSON.stringify(version)}`, () => {
    const data = fixture();
    data.pkg.version = version;
    assert.throws(() => gate(data, `refs/tags/v${version}`));
  });
}
for (const [label, mutate] of [
  ["package name", (d) => { d.pkg.name = "another-package"; }],
  ["mcpName", (d) => { d.pkg.mcpName = "io.github.other/server"; }],
  ["lock name", (d) => { d.lock.name = "other"; }],
  ["lock version", (d) => { d.lock.version = "0.1.0"; }],
  ["lock root name", (d) => { d.lock.packages[""].name = "other"; }],
  ["lock root version", (d) => { d.lock.packages[""].version = "0.1.0"; }],
  ["missing lock root", (d) => { delete d.lock.packages[""]; }],
  ["schema", (d) => { d.server.$schema = "old-schema"; }],
  ["server name", (d) => { d.server.name = "io.github.other/server"; }],
  ["server version", (d) => { d.server.version = "0.1.0"; }],
  ["extra package", (d) => { d.server.packages.push({ ...d.server.packages[0] }); }],
  ["missing package", (d) => { d.server.packages = []; }],
  ["registry type", (d) => { d.server.packages[0].registryType = "pypi"; }],
  ["registry URL", (d) => { d.server.packages[0].registryBaseUrl = "https://other.invalid"; }],
  ["identifier", (d) => { d.server.packages[0].identifier = "other"; }],
  ["package version", (d) => { d.server.packages[0].version = "0.1.0"; }],
  ["transport", (d) => { d.server.packages[0].transport.type = "http"; }],
  ["executable", (d) => { d.pkg.bin[PACKAGE_NAME] = "test/index.js"; }],
  ["missing description", (d) => { delete d.server.description; }],
  ["empty description", (d) => { d.server.description = ""; }],
  ["long description", (d) => { d.server.description = "x".repeat(101); }],
]) {
  test(`release gate rejects divergent ${label}`, () => {
    const data = fixture();
    mutate(data);
    assert.throws(() => gate(data));
  });
}
for (const runtime of ["0.1.0", "", "0.2.0\nextra"]) {
  test(`release gate rejects runtime ${JSON.stringify(runtime)}`, () => assert.throws(() => gate(fixture(), ref, runtime)));
}

test("archive allowlist accepts exactly the reviewed files", () => validateFiles(PACKAGE_FILES));
test("scripted evaluation and pure workflow files ship without tests, tooling or results", () => {
  assert.equal(PACKAGE_FILES.length, 90);
  for (const file of ["docs/SCRIPTED-EVALUATIONS.md", "docs/SCRIPTED-EVALUATIONS.fr.md", "docs/WORKFLOW-MODEL.md", "docs/WORKFLOW-MODEL.fr.md",
    "src/workflow/model.mjs", "src/workflow/events.mjs", "src/workflow/budget.mjs",
    "src/durable/schemas.js", "src/durable/state.js", "src/durable/plan.js", "src/durable/status.js",
    "src/durable/confirmation.js", "src/durable/engine.js", "src/durable-tools.js"]) assert.ok(PACKAGE_FILES.includes(file));
  for (const file of ["scripts/evaluation/run.mjs", "test/fixtures/evaluation/corpus.spec.json", ".tmp/evaluations/reports/latest.json",
    "test/workflow/model.test.mjs", "test/workflow/events.test.mjs", "test/workflow/budget.test.mjs", "test/workflow/helpers.mjs", "review-inventory.json"]) {
    assert.throws(() => validateFiles([...PACKAGE_FILES, file]));
  }
});
for (const file of ["ftp-servers.json", ".env", ".npmrc", ".git/config", ".Codex/routing-ledger.md", "test/credentials.json", "docs/secret.pem", "src/.env", "../outside", "/absolute", "src\\index.js"]) {
  test(`archive allowlist excludes ${file}`, () => assert.throws(() => validateFiles([...PACKAGE_FILES, file])));
}
test("archive rejects missing or duplicate files", () => {
  assert.throws(() => validateFiles(PACKAGE_FILES.slice(1)));
  assert.throws(() => validateFiles([...PACKAGE_FILES, PACKAGE_FILES[0]]));
  assert.throws(() => validateFiles(undefined));
});
test("changelog gate requires a dated newest section matching the release", () => {
  assert.equal(validateChangelog(`# Changelog

## [0.2.0] - 2026-09-09

### Added

## [0.1.0] - 2026-07-20
`, "0.2.0", "CHANGELOG.md"), "2026-09-09");
  assert.equal(validateChangelog("## [Unreleased]\n\n### Fixed\n\n- Pending fix.\n\n## [0.2.0] - 2026-09-09\n", "0.2.0", "CHANGELOG.md"), "2026-09-09");
  assert.equal(validateChangelog("# Changelog\r\n\r\n## [0.2.0] - 2026-09-09\r\n", "0.2.0", "CHANGELOG.fr.md"), "2026-09-09");
  for (const bad of [
    "## [Non publié]\n\n## [0.2.0] - 2026-09-09",
    "## [Unreleased] - 2026-09-09\n\n## [0.2.0] - 2026-09-09",
    "## [Unreleased]\n\n## [Unreleased]\n\n## [0.2.0] - 2026-09-09",
    "## [0.2.0] - Release candidate (2026-09-03)",
    "## [0.2.0] - Version candidate (2026-09-03)",
    "## [0.1.0] - 2026-07-20",
    "## [0.2.0]",
    "## [0.2.0] - 2026-09-09 (pending)",
    "## [0.2.0] - 2026-9-9",
    "no release section here",
  ]) assert.throws(() => validateChangelog(bad, "0.2.0", "CHANGELOG.md"));
});
for (const date of ["0001-01-01", "0099-12-31", "1900-02-28", "2000-02-29", "2100-03-01", "2024-02-29"]) {
  test(`changelog calendar accepts ${date}`, () => assert.equal(validateChangelog(`## [0.2.0] - ${date}`, "0.2.0", "fixture"), date));
}
for (const date of ["0000-01-01", "2026-00-01", "2026-01-00", "2026-13-01", "2026-04-31", "2026-02-29", "1900-02-29", "2100-02-29"]) {
  test(`changelog calendar rejects ${date}`, () => assert.throws(() => validateChangelog(`## [0.2.0] - ${date}`, "0.2.0", "fixture")));
}

test("pack metadata binds a single archive to the release", () => {
  const pack = { ...release, filename: `${PACKAGE_NAME}-0.2.0.tgz`, files: PACKAGE_FILES.map((file) => ({ path: file })) };
  assert.equal(validatePack([pack], release), pack);
  // npm 11 and earlier emit an array; npm 12 emits an object keyed by package name.
  assert.equal(validatePack({ [PACKAGE_NAME]: pack }, release), pack);
  for (const invalid of [[], [pack, pack], [{ ...pack, name: "other" }], [{ ...pack, version: "0.1.0" }], [{ ...pack, filename: "../escape.tgz" }],
    {}, { a: pack, b: pack }, { [PACKAGE_NAME]: { ...pack, version: "0.1.0" } }, null, undefined, "pack"]) {
    assert.throws(() => validatePack(invalid, release));
  }
});
test("artifact recheck requires original source and workflow bindings", () => {
  assert.throws(() => checkArtifact({ ...release, tarball: "untrusted.tgz", integrity: digest }, {}));
});

test("public npm metadata must match identity and the exact validated SHA512", () => {
  assert.equal(validatePublished(published(), release, digest).dist.integrity, digest);
  for (const key of ["name", "version", "mcpName"]) assert.throws(() => validatePublished({ ...published(), [key]: "other" }, release, digest));
  for (const value of [undefined, "sha1-bad", "sha512-invalid", integrity(Buffer.from("different tarball"))]) {
    assert.throws(() => validatePublished({ ...release, dist: { integrity: value } }, release, digest));
  }
});
test("npm verification reaches an eventual 200 with no-cache requests and equal-jitter backoff", async () => {
  let calls = 0;
  let canceled = 0;
  const clock = verificationClock();
  const result = await verifyPublished(release, digest, {
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://registry.npmjs.org/ftp-deploy-mcp/0.2.0");
      assert.equal(options.redirect, "error");
      assert.deepEqual(options.signal, { timeout: 15000 });
      assert.deepEqual(options.headers, { Accept: "application/json", "Cache-Control": "no-cache", Pragma: "no-cache" });
      calls += 1;
      return calls < 3 ? { status: 404, body: { cancel: async () => { canceled += 1; } } } : { status: 200, json: async () => published() };
    },
    ...clock,
  });
  assert.equal(result.version, release.version);
  assert.equal(calls, 3);
  assert.equal(canceled, 2);
  assert.deepEqual(clock.sleeps, [2500, 5000]);
});
test("npm verification clips backoff to and stops at its monotonic deadline", async () => {
  let calls = 0;
  const clock = verificationClock({ random: 1 });
  await assert.rejects(verifyPublished(release, digest, {
    fetchImpl: async () => { calls += 1; return { status: 404 }; },
    deadlineMs: 6000,
    ...clock,
  }), /deadline or attempt bound exhausted/);
  assert.equal(calls, 2);
  assert.deepEqual(clock.sleeps, [5000, 1000]);
});
test("npm verification keeps a secondary 32-attempt cap even when fake time does not advance", async () => {
  let calls = 0;
  let sleeps = 0;
  const clock = verificationClock();
  await assert.rejects(verifyPublished(release, digest, {
    fetchImpl: async () => { calls += 1; return { status: 404 }; },
    sleep: async () => { sleeps += 1; },
    now: clock.now,
    random: clock.random,
    timeoutSignal: clock.timeoutSignal,
  }), /after 32 attempt\(s\)/);
  assert.equal(calls, 32);
  assert.equal(sleeps, 31);
});
for (const status of [404, 408, 425, 429, 500, 502, 503, 504]) {
  test(`npm HTTP ${status} is retryable`, async () => {
    let calls = 0;
    const clock = verificationClock();
    const result = await verifyPublished(release, digest, {
      fetchImpl: async () => (++calls === 1 ? { status } : { status: 200, json: async () => published() }),
      attempts: 2,
      ...clock,
    });
    assert.equal(result.version, release.version);
    assert.equal(calls, 2);
    assert.deepEqual(clock.sleeps, [2500]);
  });
}

for (const status of [300, 400, 401, 403, 409, 418]) {
  test(`npm HTTP ${status} fails immediately and cancels its unused body`, async () => {
    let calls = 0;
    let canceled = 0;
    const clock = verificationClock();
    await assert.rejects(verifyPublished(release, digest, {
      fetchImpl: async () => { calls += 1; return { status, body: { cancel: async () => { canceled += 1; } } }; },
      sleep: async () => assert.fail("Must not retry a terminal HTTP status"),
      now: clock.now,
      timeoutSignal: clock.timeoutSignal,
    }), new RegExp(`HTTP ${status}`));
    assert.equal(calls, 1);
    assert.equal(canceled, 1);
  });
}

test("npm verification honors delta and HTTP-date Retry-After for 429/503", async () => {
  let calls = 0;
  const clock = verificationClock();
  const retryDate = new Date(clock.wallClock() + 30_000).toUTCString();
  const result = await verifyPublished(release, digest, {
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return { status: 429, headers: { get: () => "10" } };
      if (calls === 2) return { status: 503, headers: { get: () => retryDate } };
      return { status: 200, json: async () => published() };
    },
    ...clock,
  });
  assert.equal(result.version, release.version);
  assert.deepEqual(clock.sleeps, [10_000, 20_000]);
});

test("npm verification clips each request timeout to the remaining deadline", async () => {
  let calls = 0;
  const clock = verificationClock();
  const result = await verifyPublished(release, digest, {
    fetchImpl: async () => (++calls === 1
      ? { status: 429, headers: { get: () => "18" } }
      : { status: 200, json: async () => published() }),
    deadlineMs: 20_000,
    ...clock,
  });
  assert.equal(result.version, release.version);
  assert.deepEqual(clock.sleeps, [18_000]);
  assert.deepEqual(clock.timeouts, [15_000, 2_000]);
});

test("npm verification bounds Retry-After by the remaining monotonic deadline", async () => {
  let calls = 0;
  const clock = verificationClock();
  await assert.rejects(verifyPublished(release, digest, {
    fetchImpl: async () => { calls += 1; return { status: 503, headers: { get: () => "120" } }; },
    deadlineMs: 20_000,
    ...clock,
  }), /deadline or attempt bound exhausted/);
  assert.equal(calls, 1);
  assert.deepEqual(clock.sleeps, [20_000]);
});

test("npm verification retries transport and timeout failures but not redirects", async () => {
  let calls = 0;
  const clock = verificationClock();
  const result = await verifyPublished(release, digest, {
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket reset"), { code: "ECONNRESET" }) });
      if (calls === 2) throw Object.assign(new Error("request aborted"), { name: "AbortError" });
      if (calls === 3) throw Object.assign(new Error("request timed out"), { name: "TimeoutError" });
      return { status: 200, json: async () => published() };
    },
    ...clock,
  });
  assert.equal(result.version, release.version);
  assert.equal(calls, 4);
  assert.deepEqual(clock.sleeps, [2500, 5000, 10_000]);

  let ordinaryCalls = 0;
  await assert.rejects(verifyPublished(release, digest, {
    fetchImpl: async () => { ordinaryCalls += 1; throw new Error("programming failure"); },
    sleep: async () => assert.fail("Must not retry ordinary exceptions"),
    now: clock.now,
    timeoutSignal: clock.timeoutSignal,
  }), /programming failure/);
  assert.equal(ordinaryCalls, 1);

  let redirectCalls = 0;
  await assert.rejects(verifyPublished(release, digest, {
    fetchImpl: async () => { redirectCalls += 1; throw new TypeError("unexpected redirect"); },
    sleep: async () => assert.fail("Must not retry redirects"),
    now: clock.now,
    timeoutSignal: clock.timeoutSignal,
  }), /redirect/);
  assert.equal(redirectCalls, 1);
});

test("npm verification retries a body transport timeout and tolerates cancellation cleanup failure", async () => {
  let calls = 0;
  let cancellations = 0;
  const clock = verificationClock();
  const result = await verifyPublished(release, digest, {
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return { status: 200, json: async () => { throw new TypeError("body transport failed", { cause: new Error("socket reset") }); } };
      if (calls === 2) return { status: 404, body: { cancel: async () => { cancellations += 1; throw new Error("already closed"); } } };
      return { status: 200, json: async () => published() };
    },
    ...clock,
  });
  assert.equal(result.version, release.version);
  assert.equal(calls, 3);
  assert.equal(cancellations, 1);
  assert.deepEqual(clock.sleeps, [2500, 5000]);
});

test("npm malformed JSON and mismatched metadata are terminal", async () => {
  for (const fetchImpl of [
    async () => ({ status: 200, json: async () => { throw new SyntaxError("invalid JSON"); } }),
    async () => ({ status: 200, json: async () => { throw new TypeError("body is unusable"); } }),
    async () => ({ status: 200, json: async () => { throw new Error("non-transport body failure"); } }),
    async () => ({ status: 200, json: async () => ({ ...published(), mcpName: "wrong" }) }),
    async () => ({ status: 200, json: async () => ({ ...published(), dist: { integrity: integrity(Buffer.from("substituted")) } }) }),
  ]) {
    let calls = 0;
    const clock = verificationClock();
    await assert.rejects(verifyPublished(release, digest, {
      fetchImpl: async (...args) => { calls += 1; return fetchImpl(...args); },
      sleep: async () => assert.fail("Must not retry invalid results"),
      now: clock.now,
      timeoutSignal: clock.timeoutSignal,
    }));
    assert.equal(calls, 1);
  }
});

test("publication workflows remain manual, pinned and secret-scoped", () => {
  const root = new URL("../.github/workflows/", import.meta.url);
  for (const file of ["release.yml", "publish-mcp.yml"]) {
    const source = readFileSync(new URL(file, root), "utf8");
    assert.match(source, /workflow_dispatch:/);
    assert.doesNotMatch(source, /^\s+(push|pull_request):/m);
    assert.match(source, /^permissions: \{\}/m);
    assert.match(source, /persist-credentials: false/);
    assert.match(source, /timeout-minutes:/);
    assert.match(source, /cancel-in-progress: false/);
    assert.match(source, /node scripts\/release-gate\.mjs --runtime/);
    const [qualification, publication] = source.split(/^  publish:\s*$/m);
    assert.ok(qualification && publication, "Separate qualification and publication jobs are required");
    assert.doesNotMatch(qualification, /id-token:|secrets\./);
    assert.match(publication, /needs: qualify/);
    assert.equal((publication.match(/id-token: write/g) || []).length, 1);
    assert.doesNotMatch(publication, /npm (ci|install|test|run)|--runtime|release-smoke|node --test/);
    assert.equal((source.match(/ref: \$\{\{ github.sha \}\}/g) || []).length, 2, "Both fresh checkouts must use the event commit");
    assert.match(publication, /package-manager-cache: false/);
    assert.ok(qualification.indexOf("release-artifact.mjs snapshot") < qualification.indexOf("npm ci --ignore-scripts"));
    assert.match(qualification, /release-graph\.mjs .*--product-root .*node_modules\/ftp-deploy-mcp.*--install-root .*--output /);
    assert.doesNotMatch(qualification, /continue-on-error:|release-graph[^\n]+\|\|/);
    for (const use of source.matchAll(/uses: ([^\s]+)/g)) assert.match(use[1], /@[a-f0-9]{40}$/);
  }
  const npm = readFileSync(new URL("release.yml", root), "utf8");
  assert.equal((npm.match(/npm pack /g) || []).length, 1);
  assert.match(npm, /npm publish "\$RELEASE_TARBALL" --ignore-scripts --provenance/);
  assert.equal((npm.match(/secrets\./g) || []).length, 1);
  assert.ok(npm.indexOf("release-artifact.mjs snapshot") < npm.indexOf("npm ci --ignore-scripts"));
  assert.match(npm, /artifact-ids: \$\{\{ needs.qualify.outputs.artifact-id \}\}/);
  assert.match(npm, /path: \$\{\{ runner.temp \}\}\/release-input/);
  assert.match(npm, /npm audit --prefix "\$RUNNER_TEMP\/release-smoke" --omit=dev/);
  assert.match(npm, /inspect .*--expected-integrity "\$BUILD_INTEGRITY"/);
  assert.match(npm, /check .*--inventory-sha256 "\$SOURCE_INVENTORY_SHA256" --expected-integrity "\$RELEASE_INTEGRITY" --expected-tarball "\$RELEASE_TARBALL"/);
  assert.match(npm, /verify-npm .*--expected-integrity "\$RELEASE_INTEGRITY" --expected-tarball "\$RELEASE_TARBALL"/);
  const npmPublication = npm.split(/^  publish:\s*$/m)[1];
  assert.match(npmPublication, /timeout-minutes: 20/);
  assert.match(npmPublication, /- name: Verify public npm identity and original tarball integrity\r?\n        timeout-minutes: 16/);
  const uploaded = npm.match(/          path: \|\r?\n((?:            .+\r?\n?)+)/)?.[1].trim().split(/\r?\n/).map((line) => line.trim());
  assert.deepEqual(uploaded, ["${{ steps.artifact.outputs.tarball }}", "${{ runner.temp }}/release-pack.json", "${{ runner.temp }}/source-inventory.json"]);
  const mcp = readFileSync(new URL("publish-mcp.yml", root), "utf8");
  assert.doesNotMatch(mcp, /releases\/latest|secrets\./);
  assert.match(mcp, /PUBLISHER_SHA256: [a-f0-9]{64}/);
  assert.match(mcp, /sha256sum --check --strict/);
  assert.match(mcp, /release-artifact\.mjs fetch-npm .*--inventory-sha256 .*--distribution npm/);
  assert.match(mcp, /integrity: \$\{\{ steps.artifact.outputs.integrity \}\}/);
  assert.ok(mcp.indexOf("release-artifact.mjs verify-npm") < mcp.indexOf("login github-oidc"));
  const mcpPublication = mcp.split(/^  publish:\s*$/m)[1];
  assert.match(mcpPublication, /timeout-minutes: 25/);
  assert.match(mcpPublication, /- name: Require the exact identity and qualified npm integrity before authentication\r?\n        timeout-minutes: 16/);
  assert.match(mcpPublication, /QUALIFIED_INTEGRITY: \$\{\{ needs.qualify.outputs.integrity \}\}/);
  assert.match(mcpPublication, /verify-npm .*--expected-integrity "\$QUALIFIED_INTEGRITY" --distribution npm/);
  assert.ok(mcpPublication.indexOf("release-artifact.mjs verify-npm") < mcpPublication.indexOf("login github-oidc"));
});

test("CI shares pack normalization and installs only the authoritative source lock without scripts", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.equal((ci.match(/cache-dependency-path: package-lock.json/g) || []).length, 3);
  assert.match(ci, /import\{validatePack\}from'.\/scripts\/release-artifact.mjs'/);
  assert.doesNotMatch(ci, /const\[\{files\}\]|npm ci\s*\r?\n/);
  assert.match(ci, /npm run test:release/);
});

test("CI dependency review and production SBOM are bounded and least privileged", () => {
  const root = new URL("../.github/workflows/", import.meta.url);
  const ci = readFileSync(new URL("ci.yml", root), "utf8");
  const dependencyReview = ci.split(/^  dependency-review:\s*$/m)[1].split(/^  test:\s*$/m)[0];
  assert.match(ci, /^  pull_request:\s*$/m);
  assert.doesNotMatch(ci, /pull_request_target/);
  assert.match(dependencyReview, /if: github\.event_name == 'pull_request'/);
  assert.match(dependencyReview, /permissions:\r?\n      contents: read\r?\n    runs-on:/);
  assert.doesNotMatch(dependencyReview, /\b(?:security-events|id-token|issues|pull-requests):|\bwrite\b|secrets\./);
  assert.match(dependencyReview, /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1\r?\n        with:\r?\n          persist-credentials: false/);
  assert.match(dependencyReview, /actions\/dependency-review-action@a1d282b36b6f3519aa1f3fc636f609c47dddb294 # v5\.0\.0/);
  assert.match(dependencyReview, /fail-on-severity: high/);

  const supply = ci.split(/^  supply-chain:\s*$/m)[1];
  assert.match(supply, /node-version: '24\.20\.0'/);
  assert.match(supply, /node node_modules\/@cyclonedx\/cyclonedx-npm\/bin\/cyclonedx-npm-cli\.js/);
  assert.match(supply, /--omit dev/);
  assert.match(supply, /--spec-version 1\.5/);
  assert.match(supply, /--output-reproducible/);
  assert.match(supply, /--validate/);
  assert.match(supply, /npm ls --omit=dev --all --json > "\$RUNNER_TEMP\/npm-production-tree\.json"/);
  assert.match(supply, /node test\/sbom-contract\.mjs "\$SBOM_PATH" "\$NPM_TREE_PATH"/);
  assert.doesNotMatch(supply, /npm sbom|\bnpx\b/);
  assert.match(supply, /name: production-sbom/);
  assert.match(supply, /if-no-files-found: error/);
  assert.match(supply, /retention-days: 14/);
  assert.match(supply, /actions\/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7\.0\.1/);
  for (const use of ci.matchAll(/uses: ([^\s]+)/g)) assert.match(use[1], /@[a-f0-9]{40}$/);

  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.equal(pkg.devDependencies["@cyclonedx/cyclonedx-npm"], "7.0.1");
  assert.equal(pkg.dependencies["@cyclonedx/cyclonedx-npm"], undefined);
  assert.equal(lock.packages[""].devDependencies["@cyclonedx/cyclonedx-npm"], "7.0.1");
  assert.deepEqual(
    { version: lock.packages["node_modules/@cyclonedx/cyclonedx-npm"].version, integrity: lock.packages["node_modules/@cyclonedx/cyclonedx-npm"].integrity, dev: lock.packages["node_modules/@cyclonedx/cyclonedx-npm"].dev },
    { version: "7.0.1", integrity: "sha512-ad9Txz9j8cDrdzlqnqiNEu3axHDy/pv3RjnuaYk4sXvtZdl0GMts3TnKOE9ktg+oDHQiYjrIeZgjxkaRDq1nuA==", dev: true },
  );

  assert.ok(PACKAGE_FILES.every((file) => !/(?:sbom|\.cdx\.json)/i.test(file)));
  for (const file of ["release.yml", "publish-mcp.yml"]) {
    const publication = readFileSync(new URL(file, root), "utf8");
    assert.doesNotMatch(publication, /npm sbom|production-sbom|\.cdx\.json/i);
  }
});

test("CodeQL analyzes JavaScript on push, pull request and a weekly schedule with scoped permissions", () => {
  const codeql = readFileSync(new URL("../.github/workflows/codeql.yml", import.meta.url), "utf8");
  const triggers = codeql.split(/^permissions: \{\}\s*$/m)[0];
  assert.match(triggers, /^  push:\s*$/m);
  assert.match(triggers, /^  pull_request:\s*$/m);
  assert.match(triggers, /^  schedule:\s*$/m);
  assert.match(triggers, /cron: '17 4 \* \* 2'/);
  assert.doesNotMatch(codeql, /pull_request_target/);
  assert.match(codeql, /^permissions: \{\}\s*$/m);
  assert.match(codeql, /permissions:\r?\n      contents: read\r?\n      security-events: write\r?\n    runs-on:/);
  assert.equal((codeql.match(/security-events: write/g) || []).length, 1);
  assert.match(codeql, /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1\r?\n        with:\r?\n          persist-credentials: false/);
  assert.match(codeql, /github\/codeql-action\/init@6f2ac81f5cd81fe351a197ba0b00d91d03cd2aee # v4\.39\.0/);
  assert.match(codeql, /github\/codeql-action\/analyze@6f2ac81f5cd81fe351a197ba0b00d91d03cd2aee # v4\.39\.0/);
  assert.match(codeql, /languages: javascript-typescript/);
  assert.match(codeql, /build-mode: none/);
  assert.doesNotMatch(codeql, /\brun:/);
  for (const use of codeql.matchAll(/uses: ([^\s]+)/g)) assert.match(use[1], /@[a-f0-9]{40}$/);
});

function sbomFixture(identities, specVersion = "1.5") {
  return {
    bomFormat: "CycloneDX",
    specVersion,
    version: 1,
    metadata: { component: { name: "fixture-root", version: "1.0.0" } },
    components: identities.map((identity) => {
      const separator = identity.lastIndexOf("@");
      const name = identity.slice(0, separator);
      const version = identity.slice(separator + 1);
      const slash = name.indexOf("/");
      const group = name.startsWith("@") ? name.slice(0, slash) : undefined;
      const componentName = group ? name.slice(slash + 1) : name;
      const purlName = name.split("/").map(encodeURIComponent).join("/");
      return { type: "library", ...(group ? { group } : {}), name: componentName, version, purl: `pkg:npm/${purlName}@${encodeURIComponent(version)}` };
    }),
    dependencies: [],
  };
}

test("SBOM closure keeps a dev-declared package reached through production and fails closed on tampering", () => {
  const npmTree = {
    name: "fixture-root",
    version: "1.0.0",
    devDependencies: { shared: "1.2.3" },
    dependencies: { runtime: { version: "2.0.0", dependencies: { shared: { version: "1.2.3" } } } },
  };
  assert.deepEqual([...productionClosure(npmTree)].sort(), ["runtime@2.0.0", "shared@1.2.3"]);
  assert.deepEqual(assertProductionSbom(sbomFixture(["runtime@2.0.0", "shared@1.2.3"]), npmTree), { componentCount: 2 });
  assert.throws(() => assertProductionSbom(sbomFixture(["runtime@2.0.0"]), npmTree), /missing production components: shared@1\.2\.3/);
  assert.throws(() => assertProductionSbom(sbomFixture(["runtime@2.0.0", "shared@1.2.3", "rogue@9.9.9"]), npmTree), /extraneous components: rogue@9\.9\.9/);
  assert.throws(() => assertProductionSbom(sbomFixture(["runtime@2.0.0", "shared@1.2.3"], "1.6"), npmTree), /specVersion must be exactly 1\.5/);
});

test("pinned CycloneDX generator emits the complete installed production closure", { timeout: 30000 }, () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const generator = fileURLToPath(new URL("../node_modules/@cyclonedx/cyclonedx-npm/bin/cyclonedx-npm-cli.js", import.meta.url));
  const generated = spawnSync(process.execPath, [generator, "--omit", "dev", "--spec-version", "1.5", "--output-reproducible", "--output-format", "JSON", "--output-file", "-", "--validate"], { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 30000, windowsHide: true });
  assert.equal(generated.error, undefined, generated.error?.message);
  assert.equal(generated.status, 0, generated.stderr);

  assert.ok(process.env.npm_execpath, "npm_execpath is required for the qualified npm ls closure");
  const listed = spawnSync(process.execPath, [process.env.npm_execpath, "ls", "--omit=dev", "--all", "--json"], { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 30000, windowsHide: true });
  assert.equal(listed.error, undefined, listed.error?.message);
  assert.equal(listed.status, 0, listed.stderr);

  const bom = JSON.parse(generated.stdout);
  const npmTree = JSON.parse(listed.stdout);
  const result = assertProductionSbom(bom, npmTree);
  const identities = productionClosure(npmTree);
  assert.ok(result.componentCount > 0);
  for (const identity of ["zod@4.6.7", "@modelcontextprotocol/core@2.3.1", "ssh2@1.17.0"]) assert.ok(identities.has(identity), identity);
});

test("release toolchain accepts only the exact qualified Node version", () => {
  assert.equal(RELEASE_NODE_VERSION, "24.20.0");
  assert.doesNotThrow(() => assertReleaseToolchain(RELEASE_NODE_VERSION));
  for (const version of ["22.23.2", "24.19.0", "24.20.1", "25.0.0", "v24.20.0", "24.20.0-rc.1", "24.20.0+custom", " 24.20.0", null]) {
    assert.throws(() => assertReleaseToolchain(version), { code: "ERR_RELEASE_TOOLCHAIN" });
  }
});

test("all release I/O APIs refuse Node 22 before filesystem, process or network operations", () => {
  const code = `
    import assert from 'node:assert/strict';
    Object.defineProperty(process.versions, 'node', { value: '22.23.2' });
    const gate = await import(${JSON.stringify(new URL("../scripts/release-gate.mjs", import.meta.url).href)});
    const artifact = await import(${JSON.stringify(new URL("../scripts/release-artifact.mjs", import.meta.url).href)});
    const graph = await import(${JSON.stringify(new URL("../scripts/release-graph.mjs", import.meta.url).href)});
    const toolchain = await import(${JSON.stringify(new URL("../scripts/release-toolchain.mjs", import.meta.url).href)});
    assert.equal(gate.PACKAGE_NAME, 'ftp-deploy-mcp');
    assert.equal(artifact.PACKAGE_FILES.length, 90);
    assert.equal(artifact.integrity(Buffer.from('pure metadata')).startsWith('sha512-'), true);
    let contacted = false;
    const fetchImpl = async () => { contacted = true; throw new Error('network must not run'); };
    const operations = [
      () => gate.checkoutCommit('/absent'), () => gate.validateCheckout('/absent', {}, ''),
      () => gate.readRelease('/absent'), () => artifact.readBoundedFile('/absent', 1),
      () => artifact.captureSourceInventory('/absent', {}), () => artifact.approvedSource({}),
      () => artifact.inspectArtifact('/absent', {}), () => artifact.checkArtifact({}, {}),
      () => artifact.buildSourceArtifact('/absent', {}),
      () => artifact.downloadRegistryArchive('invalid', { fetchImpl }),
      () => artifact.fetchNpmArtifact('/absent', {}, { fetchImpl }),
      () => artifact.verifyPublished({}, undefined, { fetchImpl }),
      () => graph.compareInstalledGraph({}), () => graph.verifyInstalledGraph({}),
      () => toolchain.releaseToolchainVersions(),
    ];
    for (const operation of operations) await assert.rejects(async () => operation(), { code: 'ERR_RELEASE_TOOLCHAIN' });
    assert.equal(contacted, false);
    console.log('15 guarded APIs rejected; pure imports work under Node 22');
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", code], { encoding: "utf8", timeout: 15000, windowsHide: true });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /15 guarded APIs rejected/);
});

test("release CLIs and all four complete test modules reject unqualified Node before fixtures", () => {
  const preload = "data:text/javascript," + encodeURIComponent("Object.defineProperty(process.versions, 'node', { value: '22.23.2' });");
  for (const file of ["scripts/release-toolchain.mjs", "scripts/release-gate.mjs", "scripts/release-artifact.mjs", "scripts/release-graph.mjs", "test/release-gates.js", "test/release-artifact.js", "test/release-npm-pack.js", "test/release-graph.js"]) {
    const result = spawnSync(process.execPath, ["--import", preload, fileURLToPath(new URL("../" + file, import.meta.url))], { encoding: "utf8", timeout: 15000, windowsHide: true });
    assert.equal(result.error, undefined, file);
    assert.notEqual(result.status, 0, file);
    assert.match(result.stderr, /ERR_RELEASE_TOOLCHAIN/, file);
    assert.doesNotMatch(result.stderr, /ENOENT|EACCES|ETIMEDOUT/, file);
  }
});

test("release toolchain records the actual Node, libuv, bundled npm and tar versions", () => {
  const versions = releaseToolchainVersions();
  assert.equal(versions.node, RELEASE_NODE_VERSION);
  assert.equal(versions.libuv, process.versions.uv);
  assert.equal(versions.platform, process.platform);
  assert.equal(versions.arch, process.arch);
  assert.match(versions.npm, /^\d+\.\d+\.\d+$/);
  assert.match(versions.tar, /tar/i);
});

test("CI separates nine runtime jobs from exact-toolchain release jobs with three fixed macOS passes", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const runtime = ci.split(/^  test:\s*$/m)[1].split(/^  release:\s*$/m)[0];
  const qualification = ci.split(/^  release:\s*$/m)[1].split(/^  supply-chain:\s*$/m)[0];
  assert.match(runtime, /os: \[ubuntu-latest, windows-latest, macos-latest\]/);
  assert.match(runtime, /node: \[22, 24, 26\]/);
  assert.doesNotMatch(runtime, /test:release|release-toolchain/);
  assert.match(qualification, /os: \[ubuntu-latest, windows-latest, macos-latest\]/);
  assert.match(qualification, /node-version: '24\.20\.0'/);
  assert.match(qualification, /timeout-minutes: 10/);
  assert.equal((qualification.match(/npm run test:release/g) ?? []).length, 3);
  assert.equal((qualification.match(/if: \$\{\{ !cancelled\(\) && runner.os == 'macOS' \}\}/g) ?? []).length, 2);
  assert.doesNotMatch(qualification, /continue-on-error|--test-name-pattern|--test-skip-pattern|\|\|\s*true|retry/);
  assert.equal((qualification.match(/shell: bash/g) ?? []).length, 4, "Explicit bash preserves pipefail for every tee pipeline");
  assert.match(qualification, /release-toolchain\.json/);
  assert.match(qualification, /release-tests-\*\.tap/);
  const supply = ci.split(/^  supply-chain:\s*$/m)[1];
  assert.match(supply, /node-version: '24\.20\.0'/);
  assert.match(supply, /node scripts\/release-toolchain\.mjs/);
  for (const file of ["release.yml", "publish-mcp.yml"]) {
    const workflow = readFileSync(new URL("../.github/workflows/" + file, import.meta.url), "utf8");
    assert.equal((workflow.match(/node-version: '24\.20\.0'/g) ?? []).length, 2);
    assert.equal((workflow.match(/node scripts\/release-toolchain\.mjs/g) ?? []).length, 1);
    const [qualified, privileged] = workflow.split(/^  publish:\s*$/m);
    assert.ok(qualified.indexOf("release-artifact.mjs snapshot") < qualified.indexOf("node scripts/release-toolchain.mjs"));
    assert.ok(qualified.indexOf("node scripts/release-toolchain.mjs") < qualified.indexOf("npm ci --ignore-scripts"));
    assert.doesNotMatch(privileged, /release-toolchain\.mjs/);
  }
});

const registryURL = "https://registry.npmjs.org/ftp-deploy-mcp/-/ftp-deploy-mcp-0.2.1.tgz";
function downloadFixture(chunks = [Buffer.from("archive")], { status = 200, url = registryURL, length } = {}) {
  let canceled = 0, released = 0;
  const response = { status, url, headers: { get: () => length ?? null }, body: {
    cancel: async () => { canceled += 1; },
    getReader: () => ({ read: async () => chunks.length ? { value: chunks.shift(), done: false } : { done: true },
      cancel: async () => { canceled += 1; }, releaseLock: () => { released += 1; } }),
  } };
  return { fetchImpl: async (_url, options) => { assert.equal(options.redirect, "error"); assert.ok(options.signal instanceof AbortSignal); return response; },
    counts: () => ({ canceled, released }) };
}
test("registry downloads retain the original bytes and release their reader", async () => {
  const f = downloadFixture([Buffer.from("one"), Buffer.from("two")]);
  assert.equal((await downloadRegistryArchive(registryURL, f)).toString(), "onetwo");
  assert.deepEqual(f.counts(), { canceled: 1, released: 1 });
});
test("registry downloads reject redirects, unsafe URLs and oversized declarations before reading", async () => {
  for (const url of [registryURL.replace("https:", "http:"), registryURL + "?x=1", registryURL.replace("registry.npmjs.org", "example.com"), registryURL.replace(".tgz", "-source.tar.gz")]) {
    await assert.rejects(downloadRegistryArchive(url, { fetchImpl: async () => assert.fail("No unsafe fetch") }), /fixed official/);
  }
  for (const settings of [{ status: 302 }, { url: "https://example.com/archive" }, { length: String(MAX_ARCHIVE_BYTES + 1) }, { length: "-1" }]) {
    const f = downloadFixture([], settings); await assert.rejects(downloadRegistryArchive(registryURL, f));
    assert.deepEqual(f.counts(), { canceled: 1, released: 0 });
  }
});
test("verify-npm requires a pinned integrity before inspecting a checkout or querying npm", () => {
  const script = fileURLToPath(new URL("../scripts/release-artifact.mjs", import.meta.url));
  for (const args of [[], ["--expected-integrity", "untrusted"]]) {
    const result = spawnSync(process.execPath, [script, "verify-npm", "--source-root", script, ...args],
      { encoding: "utf8", timeout: 15000, windowsHide: true });
    assert.equal(result.status, 1, result.error);
    assert.match(result.stderr, /Original artifact SHA512 is required/);
  }
});
test("registry streaming byte cap and total deadline reject with reader cleanup", async () => {
  const f = downloadFixture([Buffer.alloc(MAX_ARCHIVE_BYTES), Buffer.from("x")]);
  await assert.rejects(downloadRegistryArchive(registryURL, f), /compressed byte bound/);
  assert.deepEqual(f.counts(), { canceled: 1, released: 1 });
  const timed = downloadFixture(); let calls = 0;
  await assert.rejects(downloadRegistryArchive(registryURL, { ...timed, checkpoint: () => { if (++calls > 3) throw new Error("deadline"); return 1000; } }), /deadline/);
  assert.deepEqual(timed.counts(), { canceled: 1, released: 1 });
});
