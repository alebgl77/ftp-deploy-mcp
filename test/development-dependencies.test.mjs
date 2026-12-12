import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateDependencies } from "../scripts/release-gate.mjs";

const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));

test("the JSON SBOM validator is installed explicitly as development tooling", () => {
  const pkg = read("../package.json");
  const lock = read("../package-lock.json");
  validateDependencies(pkg, lock);
  for (const name of ["@cyclonedx/cyclonedx-npm", "ajv", "ajv-formats", "ajv-formats-draft2019"]) {
    const record = lock.packages[`node_modules/${name}`];
    assert.equal(record.version, pkg.devDependencies[name], name);
    assert.equal(record.dev, true, name);
    assert.notEqual(record.optional, true, name);
  }
  assert.ok(!Object.keys(lock.packages).some((key) => key.endsWith("/libxmljs2")),
    "The JSON-only SBOM build must not pull in the native XML toolchain");
});

for (const target of ["manifest", "lock root"]) {
  test(`reject dependency overrides in the ${target}`, () => {
    const pkg = read("../package.json");
    const lock = read("../package-lock.json");
    const root = target === "manifest" ? pkg : lock.packages[""];
    root.overrides = { "cacache@19.0.1": { glob: "14.0.2" } };
    assert.throws(() => validateDependencies(pkg, lock), /must not declare overrides/);
  });
}
