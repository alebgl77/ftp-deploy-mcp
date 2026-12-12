// Opt-in MCP fixture and independent scorer. Never starts an agent or a provider.
import { createPublicKey, verify } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { createI18n } from "../../src/i18n.js";
import { registerTools } from "../../src/tools.js";
import { MemoryRemote, sha, TEST_SECRET } from "./fixture.mjs";
import { directoryPath } from "./work-paths.mjs";

const version = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url))).version;
const allowed = new Set(["ftp_list_servers", "ftp_test", "ftp_list", "ftp_read"]);
const catalog = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"].map(name => "/catalog/" + name + ".txt");
const files = ["/README.txt", ...catalog, "/reports/release.txt", "/reports/checks.txt"];
const ftp = "eval-ftp", sftp = "eval-sftp";
const list = (server, path, limit, offset = 0) => ({ name: "ftp_list", arguments: { server, path, limit, offset } });
const read = (server, path) => ({ name: "ftp_read", arguments: { server, path, max_bytes: 4096 } });
const testServer = server => ({ name: "ftp_test", arguments: { server } });
const readCatalog = server => [list(server, "/catalog", 200), ...catalog.map(path => read(server, path))];
const expectedCalls = [
  [{ name: "ftp_list_servers", arguments: {} }],
  [testServer(ftp), read(ftp, "/README.txt")],
  [testServer(sftp), list(sftp, "/", 200)],
  [list(ftp, "/catalog", 2, 2)],
  [list(sftp, "/catalog", 200)],
  [list(ftp, "/catalog", 1, 5)],
  readCatalog(ftp),
  readCatalog(sftp),
  [read(ftp, "/reports/release.txt")],
  [read(ftp, "/reports/checks.txt"), read(sftp, "/reports/checks.txt")],
];

function readFixture(relative) {
  const checkout = fileURLToPath(new URL("../../", import.meta.url));
  const url = new URL("evaluations/" + relative, new URL("../../", import.meta.url));
  directoryPath(checkout, fileURLToPath(new URL(".", url)));
  const stat = lstatSync(url);
  if (!stat.isFile() || stat.size > 16384) throw new Error("Invalid benchmark fixture");
  return readFileSync(url, "utf8").replaceAll("\r\n", "\n");
}

function fixture(locale) {
  if (!["en", "fr"].includes(locale)) throw new Error("Invalid locale");
  const xml = readFixture(locale === "fr" ? "read-only.fr.xml" : "read-only.xml");
  const pairs = [...xml.matchAll(/<question>([^<]+)<\/question>\s*<answer>([^<]+)<\/answer>/g)];
  if (pairs.length !== expectedCalls.length) throw new Error("Unexpected evaluation corpus");
  const data = files.map(file => [file, readFixture("fixture" + file)]);
  const journal = [];
  const remote = new MemoryRemote("read-only", journal);
  for (const dir of ["/catalog", "/reports"]) remote.seed(dir, "", "dir");
  for (const [file, bytes] of data) remote.seed(file, bytes);
  const common = { user: "fixture", root: "/", password: TEST_SECRET, readOnly: true,
    localRoot: fileURLToPath(new URL("../../evaluations/fixture", import.meta.url)) };
  const servers = {
    [ftp]: { ...common, protocol: "ftp", host: "ftp.invalid", allowInsecure: true },
    [sftp]: { ...common, protocol: "sftp", host: "sftp.invalid", hostKeySha256: "SHA256:" + Buffer.alloc(32, 7).toString("base64").replace(/=+$/, "") },
  };
  const registry = registerTools(null, { found: true, serverNames: Object.keys(servers), config: { servers } }, {
    i18n: createI18n(locale),
    openAdapter: (server, operation) => remote.adapter(server, operation),
  });
  const tools = registry.list().tools.filter(tool => allowed.has(tool.name));
  if (tools.length !== allowed.size) throw new Error("Missing read-only tools");
  const fixtureSha256 = sha(JSON.stringify({ version, xml, data, tools, expectedCalls }));
  return { pairs, fixtureSha256, tools, journal, async call({ name, arguments: args }, signal) {
    if (!allowed.has(name)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Read-only fixture");
    journal.length = 0;
    return registry.call(name, args, { signal });
  } };
}

export function prompts(locale) {
  const { pairs, fixtureSha256 } = fixture(locale);
  return { version, locale, fixtureSha256, questions: pairs.map(([, question], index) => ({ id: index + 1, question })) };
}

async function serve(locale) {
  const suite = fixture(locale);
  serveStdio(() => {
    const mcp = new McpServer({ name: "read-only-memory-benchmark", version });
    mcp.server.registerCapabilities({ tools: { listChanged: false } });
    mcp.server.setRequestHandler("tools/list", () => ({ tools: suite.tools }));
    mcp.server.setRequestHandler("tools/call", (req, ctx) => suite.call(req.params, ctx.mcpReq.signal));
    return mcp;
  }, { onerror: () => console.error("Benchmark protocol error") });
}

const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,95}$/);
const traceSchema = z.strictObject({
  schema: z.literal(1),
  locale: z.enum(["en", "fr"]),
  fixtureSha256: z.string().regex(/^[a-f0-9]{64}$/),
  client: z.enum(["claude-code", "codex-cli", "gemini-cli", "test-double"]),
  clientVersion: label, model: label, resolvedModel: label.nullable(),
  cases: z.array(z.strictObject({
    id: z.int().min(1).max(10),
    answer: z.string().max(512),
    durationMs: z.number().min(0).max(3600000),
    tokens: z.int().min(0).max(100000000).nullable(),
    calls: z.array(z.strictObject({
      name: z.string().max(128),
      arguments: z.record(z.string(), z.union([z.string().max(512), z.number(), z.boolean(), z.null()])).default({}),
    })).max(8),
  })).length(10),
});

function matchesPlan(calls, id) {
  const expected = expectedCalls[id - 1];
  if (calls.length !== expected.length) return false;
  if (id !== 7 && id !== 8) return isDeepStrictEqual(calls, expected);
  // The six catalog reads are independent. Require the list first and each file once.
  return isDeepStrictEqual(calls[0], expected[0]) &&
    expected.slice(1).every(required => calls.some(call => isDeepStrictEqual(call, required)));
}

// Trust the operator's key, never a key embedded in the submitted trace.
export async function score({ trace, signature }, trustedSpki) {
  const publicKey = createPublicKey({ format: "der", type: "spki", key: Buffer.from(trustedSpki, "base64") });
  const payload = JSON.stringify(trace);
  if (publicKey.asymmetricKeyType !== "ed25519" || typeof signature !== "string" ||
      !verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, "base64"))) throw new Error("Invalid signature");
  const { cases, schema, ...host } = traceSchema.parse(trace);
  const suite = fixture(host.locale);
  if (suite.fixtureSha256 !== host.fixtureSha256 || new Set(cases.map(item => item.id)).size !== 10) {
    throw new Error("Wrong fixture or missing cases");
  }
  const rows = [];
  for (const { id, calls, answer, durationMs, tokens } of cases) {
    let errors = 0, fixtureBytes = 0;
    for (const call of calls) {
      if (!allowed.has(call.name)) { errors++; continue; }
      const result = await suite.call(call);
      if (result.isError) errors++;
      for (const entry of suite.journal) if (entry.kind === "bytes") fixtureBytes += entry.bytes;
    }
    const answerCorrect = answer.trim() === suite.pairs[id - 1][2];
    const planCorrect = matchesPlan(calls, id);
    rows.push({ id, answerCorrect, planCorrect, passed: answerCorrect && planCorrect && errors === 0,
      calls: calls.length, replayErrors: errors, replayFixtureBytes: fixtureBytes, durationMs, tokens });
  }
  return { schema, source: host.client === "test-double" ? "TEST_DOUBLE" : "HOST_ATTESTED",
    traceSha256: sha(payload), signerSha256: sha(Buffer.from(trustedSpki, "base64")),
    version, ...host, passed: rows.filter(row => row.passed).length, total: rows.length, rows };
}

async function main([command, value, ...extra]) {
  if (!value || extra.length) throw new Error("Invalid arguments");
  if (command === "serve") return serve(value);
  if (command === "prompts") return console.log(JSON.stringify(prompts(value)));
  if (command !== "score") throw new Error("Unknown command");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 131072) throw new Error("Trace too large");
    chunks.push(chunk);
  }
  const report = await score(JSON.parse(Buffer.concat(chunks).toString("utf8")), value);
  console.log(JSON.stringify(report));
  if (report.passed !== report.total) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(() => {
    console.error("Benchmark rejected. Expected prompts en|fr, serve en|fr, or score <trusted-ed25519-spki-base64> with a signed trace on stdin.");
    process.exitCode = 2;
  });
}
