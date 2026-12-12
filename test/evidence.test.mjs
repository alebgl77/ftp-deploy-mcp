import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { publishDeploymentPlan } from "../src/durable/plan.js";
import { openDurableState } from "../src/durable/state.js";
import { fakeAdapter, fixture, operation, sha256, write } from "./durable/helpers.mjs";

const entry = fileURLToPath(new URL("../src/index.js", import.meta.url));
const planId = "pln_12345678-1234-4234-8234-123456789abc";
const privateName = "credential-secret.txt";

async function setup(t) {
  const f = await fixture(t);
  const config = await write(f.root, "config.json", JSON.stringify(f.loaded.config));
  function cli(...args) {
    const result = spawnSync(process.execPath, [entry, "evidence", ...args, "--config", config], {
      cwd: f.root, encoding: "utf8", timeout: 20000, windowsHide: true,
      env: { ...process.env, FTP_MCP_LANG: "en", NODE_OPTIONS: "" },
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, /credential-secret|passphrase-secret|private-key-secret|EXAMPLE\.test|secret-content|raw-error-secret/i);
    assert.ok(!(result.stdout + result.stderr).includes(f.root));
    return result;
  }
  return { ...f, cli };
}

async function publish(f, count = 1) {
  await write(f.localRoot, privateName, "secret-content");
  for (let i = 1; i < count; i++) await write(f.localRoot, "item-" + i, "item");
  const state = await openDurableState({ loaded: f.loaded, create: true });
  try {
    return await publishDeploymentPlan({ store: state.store, loaded: f.loaded, input: { local_dir: "." },
      adapter: fakeAdapter(f.server, { [privateName]: { kind: "absent" } }), operation: operation(), now: 1, planId });
  } finally { await state.close(); }
}

test("evidence exports all plan rows beyond one MCP page, with digests and no names", async (t) => {
  const f = await setup(t);
  const built = await publish(f, 101);
  const plan = path.join(f.stateDir, "plans", planId + ".json");
  const before = await fs.readFile(plan);
  const result = f.cli(planId);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.phase, "planned");
  assert.equal(report.plan_expired, true);
  assert.equal(report.plan_digest, built.output.plan_digest);
  assert.equal(report.operation_id, null);
  assert.equal(report.journal_digest, null);
  assert.equal(report.files.length, 101);
  assert.equal(report.files[0].before_sha256, null);
  assert.equal(report.files[0].planned_sha256, sha256("secret-content"));
  assert.equal(report.files.at(-1).index, 100);
  assert.equal(report.files[1].before_sha256, built.plan.files[1].before.sha256);
  assert.deepEqual(report.delta, built.output.delta);
  assert.deepEqual(report.risk, built.output.risk);
  assert.equal(report.guarantees.exactly_once, false);
  assert.ok(!("server" in report));
  assert.ok(report.files.every((file) => !("local_path" in file || "remote_path" in file)));
  const html = f.cli(planId, "--format", "html", "--lang", "fr");
  assert.equal(html.status, 0, html.stderr);
  assert.match(html.stdout, /Ce plan a expiré/);
  assert.deepEqual(await fs.readFile(plan), before);
});

test("evidence preserves uncertain journal states in JSON and localized static HTML", async (t) => {
  const f = await setup(t);
  const built = await publish(f);
  const state = await openDurableState({ loaded: f.loaded, create: false });
  let operationId, tip;
  try {
    const event = (type, fields) => ({ v: 1, scope: "apply", type, ...fields });
    const claim = await state.store.claim({ planId, keyHash: sha256("secret-idempotency-key"), targetHash: built.targetHash,
      reservation: built.reservation, initialEvent: event("INIT", { planDigest: built.output.plan_digest, fileCount: 1 }), ...built.policy });
    operationId = claim.operationId;
    const writer = await state.store.openJournal(operationId, built.policy);
    const attempt = { i: 0, a: 1 };
    await writer.append(event("STAGE_INTENT", { ...attempt, token: "1".repeat(32) }), { budget: "apply" });
    await writer.append(event("STAGED", { ...attempt, mode: 0o644 }), { budget: "apply" });
    await writer.append(event("PROMOTING", attempt), { budget: "apply" });
    tip = writer.metadata.tip;
  } finally { await state.close(); }

  const result = f.cli(operationId, "--format", "json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.operation_id, operationId);
  assert.equal(report.journal_digest, tip.hash);
  assert.equal(report.journal_seq, tip.seq);
  assert.equal(report.needs_reconciliation, true);
  assert.equal(report.complete, false);
  assert.equal(report.files[0].uncertain, true);
  assert.equal(report.counts.applied, 0);
  for (const [locale, message] of [["en", "Review required"], ["fr", "Vérification requise"]]) {
    const html = f.cli(operationId, "--format", "html", "--lang", locale);
    assert.equal(html.status, 0, html.stderr);
    assert.ok(html.stdout.startsWith('<!doctype html>\n<html lang="' + locale + '">'));
    assert.ok(html.stdout.includes(message));
    assert.doesNotMatch(html.stdout, /Ce plan a expiré|This plan has expired/);
    assert.ok(html.stdout.includes(tip.hash));
    assert.ok(html.stdout.includes(sha256("secret-content")));
    assert.match(html.stdout, /default-src 'none'/);
    assert.doesNotMatch(html.stdout, /<script|https?:|secret-idempotency-key|11111111111111111111111111111111/i);
  }
});

test("invalid arguments, missing storage and corrupt state emit no partial report", async (t) => {
  const f = await setup(t);
  for (const args of [["raw-error-secret"], [planId, "--format", "xml"], [planId, "--out", "never.html"], [planId]]) {
    const result = f.cli(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
  }
  await assert.rejects(fs.stat(f.stateDir), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(f.root, "never.html")), { code: "ENOENT" });
  await publish(f);
  await fs.writeFile(path.join(f.stateDir, "plans", planId + ".json"), "raw-error-secret");
  const result = f.cli(planId, "--format", "html");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /DURABLE_STATE_CORRUPT/);
});
