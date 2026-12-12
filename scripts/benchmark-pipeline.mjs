// Isolate the cost of waiting for WRITE acknowledgements on a loopback server.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { connect } from "../src/adapters/sftp.js";
import { normalizeServer } from "../src/config.js";
import { createOperation } from "../src/operations.js";
import { uploadVerified } from "../src/transfers.js";
import { startSftpServer } from "../test/sftp-server.js";

const { values } = parseArgs({ options: { "write-delay-ms": { type: "string", default: "5" } } });
assert.match(values["write-delay-ms"], /^(?:[0-9]|[1-9][0-9]|100)$/, "--write-delay-ms requires an integer from 0 to 100");
const writeDelayMs = Number(values["write-delay-ms"]);
const credentials = { user: "fixture", password: "fixture" };
const rounds = 6;
const payload = Buffer.alloc(1024 * 1024);
for (let i = 0; i < payload.length; i += 4) payload.writeUInt32LE(i, i);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-pipeline-"));
const root = path.join(dir, "remote");
const source = path.join(dir, "input");
const destination = path.join(root, "output");
let writes = 0;

async function measure(server, sftpPipelining) {
  const adapter = await connect(normalizeServer("bench", {
    protocol: "sftp", host: "127.0.0.1", port: server.port, ...credentials,
    sftpPipelining, hostKeySha256: server.hostKeySha256,
  }));
  try {
    writes = 0;
    const operation = createOperation();
    const start = performance.now();
    await operation.run(() => uploadVerified({
      adapter, source, target: "/output", maxBytes: payload.length, operation,
    }));
    const ms = Number((performance.now() - start).toFixed(2));
    assert.deepEqual(fs.readFileSync(destination), payload);
    assert.deepEqual(fs.readdirSync(root), ["output"]);
    fs.unlinkSync(destination);
    return { ms, writes };
  } finally {
    await adapter.close();
  }
}

let server;
try {
  fs.mkdirSync(root);
  fs.writeFileSync(source, payload);
  server = await startSftpServer({ root, ...credentials, writeDelayMs, onWrite: () => { writes++; } });
  const samples = { sequential: [], pipelined: [] };
  for (let pair = -1; pair < rounds; pair++) {
    for (const enabled of pair % 2 ? [true, false] : [false, true]) {
      const sample = await measure(server, enabled);
      if (pair >= 0) samples[enabled ? "pipelined" : "sequential"].push(sample);
    }
  }
  const medianMs = {};
  for (const [mode, runs] of Object.entries(samples)) {
    const sorted = runs.map(({ ms }) => ms).sort((a, b) => a - b);
    medianMs[mode] = Number(((sorted[rounds / 2 - 1] + sorted[rounds / 2]) / 2).toFixed(3));
  }
  console.log(JSON.stringify({
    node: process.version, os: process.platform, arch: process.arch, transport: "sftp-loopback",
    writeDelayMs, inputBytes: payload.length, rounds, medianMs, samples,
  }, null, 2));
} finally {
  await server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
