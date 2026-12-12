import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { prompts, score } from "../scripts/evaluation/agent-benchmark.mjs";

const entry = fileURLToPath(new URL("../scripts/evaluation/agent-benchmark.mjs", import.meta.url));
const keys = generateKeyPairSync("ed25519");
const trusted = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const envelope = trace => ({ trace, signature: sign(null, Buffer.from(JSON.stringify(trace)), keys.privateKey).toString("base64") });

function reference(locale) {
  const { questions, fixtureSha256 } = prompts(locale);
  assert.equal(questions.length, 10);
  assert.ok(questions.every(question => Object.keys(question).sort().join() === "id,question"));
  assert.ok(!JSON.stringify(questions).includes("redwood"));
  const ftp = "eval-ftp", sftp = "eval-sftp";
  const read = (server, path) => ({ name: "ftp_read", arguments: { server, path, max_bytes: 4096 } });
  const list = (server, limit = 200, offset = 0, path = "/catalog") => ({ name: "ftp_list", arguments: { server, path, limit, offset } });
  const connect = server => ({ name: "ftp_test", arguments: { server } });
  const catalog = server => [list(server), ...["foxtrot", "bravo", "alpha", "charlie", "delta", "echo"].map(name => read(server, "/catalog/" + name + ".txt"))];
  const examples = [
    ["eval-sftp", [{ name: "ftp_list_servers", arguments: {} }]],
    ["FDMCP-EVAL-2026-09", [connect(ftp), read(ftp, "/README.txt")]],
    ["3", [connect(sftp), list(sftp, 200, 0, "/")]],
    ["total=6,count=2,offset=2,limit=2,has_more=true,next_offset=4", [list(ftp, 2, 2)]],
    ["6", [list(sftp)]], ["has_more=false,next_offset=null", [list(ftp, 1, 5)]],
    ["foxtrot", catalog(ftp)], ["31", catalog(sftp)], ["redwood", [read(ftp, "/reports/release.txt")]],
    ["true", [read(ftp, "/reports/checks.txt"), read(sftp, "/reports/checks.txt")]],
  ];
  return { schema: 1, client: "test-double", clientVersion: "1.0", model: "fixture", resolvedModel: null,
    locale, fixtureSha256, cases: examples.map(([answer, calls], i) => ({ id: i + 1, answer, calls, durationMs: 1, tokens: null })) };
}

for (const locale of ["fr", "en"]) {
  test("signed " + locale + " double replays the ten XML cases without inventing token counts", async () => {
    const report = await score(envelope(reference(locale)), trusted);
    assert.equal(report.source, "TEST_DOUBLE");
    assert.equal(report.passed, 10);
    assert.equal(report.rows[6].calls, 7);
    assert.ok(report.rows[6].replayFixtureBytes > 0);
    assert.equal(report.rows[6].tokens, null);
    assert.equal(report.resolvedModel, null);
    assert.ok(!JSON.stringify(report).includes("redwood"));
  });
}

test("omitted MCP arguments are empty and required parameters still fail replay", async () => {
  const trace = reference("en");
  delete trace.cases[0].calls[0].arguments;
  delete trace.cases[1].calls[0].arguments;
  const report = await score(envelope(trace), trusted);
  assert.equal(report.rows[0].passed, true);
  assert.equal(report.rows[1].planCorrect, false);
  assert.equal(report.rows[1].replayErrors, 1);
  assert.equal(report.passed, 9);
});

test("wrong answer, guessed answer, repeated read and attempted mutation fail separately", async () => {
  const trace = reference("en");
  trace.cases[0].answer = "do-not-export";
  trace.cases[1].calls = [];
  trace.cases[6].calls[1] = trace.cases[6].calls[2];
  trace.cases[9].calls.push({ name: "ftp_delete", arguments: { path: "do-not-export" } });
  const report = await score(envelope(trace), trusted);
  assert.equal(report.passed, 6);
  assert.equal(report.rows[0].answerCorrect, false);
  assert.equal(report.rows[1].planCorrect, false);
  assert.equal(report.rows[6].planCorrect, false);
  assert.equal(report.rows[9].replayErrors, 1);
  assert.ok(!JSON.stringify(report).includes("do-not-export"));
});

test("reject forged signatures, inconsistent corpus, extra fields and incomplete coverage", async () => {
  const trace = reference("en");
  const forged = envelope(trace);
  trace.client = "codex-cli";
  await assert.rejects(score(forged, trusted), /signature/);
  for (const edit of [
    t => { t.locale = "fr"; }, t => { t.cases[0].id = 2; }, t => { t.cases.pop(); },
    t => { t.cases[0].tokens = -1; }, t => { t.cases[0].calls = Array(9).fill(t.cases[0].calls[0]); },
    t => { t.score = 10; },
  ]) {
    const changed = reference("en");
    edit(changed);
    await assert.rejects(score(envelope(changed), trusted));
  }
});

test("stdio exposes only the four fixture tools and ignores the deployment environment", { timeout: 20000 }, async t => {
  const client = new Client({ name: "offline-double", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, "serve", "fr"],
    env: { FTP_MCP_CONFIG: "missing-deployment-config.json" }, stderr: "pipe" });
  transport.stderr?.resume();
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ["ftp_list", "ftp_list_servers", "ftp_read", "ftp_test"]);
  const servers = await client.callTool({ name: "ftp_list_servers" });
  assert.match(servers.content[0].text, /eval-sftp/);
  const result = await client.callTool(reference("fr").cases[8].calls[0]);
  assert.match(result.content[0].text, /redwood/);
  const page = await client.callTool({ name: "ftp_read", arguments: {
    server: "eval-sftp", path: "/README.txt", offset_bytes: 2, max_bytes: 5,
  } });
  assert.equal(page.isError, undefined);
  assert.equal(page.content[0].text.split("\n\n").at(-1), "xture");
  await assert.rejects(client.callTool({ name: "ftp_delete", arguments: {} }));
});

function runScore(input) {
  return spawnSync(process.execPath, [entry, "score", trusted], { input, encoding: "utf8", env: {}, timeout: 15000 });
}

test("CLI distinguishes passing traces from a failed benchmark", () => {
  const trace = reference("fr");
  for (const failures of [0, 1]) {
    if (failures) trace.cases[4].answer = "";
    const result = runScore(JSON.stringify(envelope(trace)));
    assert.equal(result.status, failures, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.passed, 10 - failures);
    assert.equal(report.source, "TEST_DOUBLE");
  }
});

test("CLI rejects oversized or malformed stdin with a generic diagnostic", () => {
  for (const input of ["not-json-secret", "x".repeat(131073)]) {
    const result = runScore(input);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /not-json-secret/);
  }
});
