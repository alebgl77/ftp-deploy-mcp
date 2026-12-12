// Run from the repository with node scripts/benchmark-sftp.mjs after npm ci --ignore-scripts.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { connect } from "../src/adapters/sftp.js";
import { normalizeServer } from "../src/config.js";
import { createOperation } from "../src/operations.js";
import { uploadVerified } from "../src/transfers.js";
import { startSftpServer } from "../test/sftp-server.js";

const host = "127.0.0.1";
const credentials = { user: "fixture", password: "fixture" };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sftp-bench-"));
const root = path.join(dir, "remote");
const source = path.join(dir, "source");
const rounds = 6;
const rows = Array.from({ length: 16384 }, (_, i) =>
  JSON.stringify({ id: i, product: "Item " + (i % 1193), price: (i * 331) % 5000, available: i % 7 !== 0 }));
const text = Buffer.from(rows.join("\n") + "\n");
const cases = [
  ["catalog", [text]],
  ["catalog.gz", [gzipSync(text)]],
  ["32 parts", Array.from({ length: 32 }, (_, i) =>
    text.subarray(Math.floor(i * text.length / 32), Math.floor((i + 1) * text.length / 32)))],
];

// Count encrypted SSH bytes on the loopback connection, excluding the handshake.
async function measure(server, negotiated, enabled, files) {
  let socket;
  const meter = net.createServer((client) => {
    socket = client;
    const upstream = net.connect(server.port, host);
    client.setNoDelay();
    upstream.setNoDelay();
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  let adapter;
  try {
    meter.listen(0, host);
    await once(meter, "listening");
    negotiated.length = 0;
    adapter = await connect(normalizeServer("bench", {
      protocol: "sftp", host, port: meter.address().port, ...credentials,
      sftpCompression: enabled, hostKeySha256: server.hostKeySha256,
    }));
    const expected = enabled ? "zlib@openssh.com" : "none";
    assert.deepEqual(negotiated, [[expected, expected]]);
    const beforeUp = socket.bytesRead;
    const beforeDown = socket.bytesWritten;
    const start = performance.now();
    for (const [i, payload] of files.entries()) {
      const operation = createOperation();
      await operation.run(() => uploadVerified({
        adapter, source: path.join(source, String(i)), target: "/" + i,
        maxBytes: payload.length, operation,
      }));
    }
    const ms = Number((performance.now() - start).toFixed(2));
    const up = socket.bytesRead - beforeUp;
    const down = socket.bytesWritten - beforeDown;
    assert.ok(up > 0 && down > 0);
    for (const [i, payload] of files.entries()) {
      const destination = path.join(root, String(i));
      assert.deepEqual(fs.readFileSync(destination), payload);
      fs.unlinkSync(destination);
    }
    return { up, down, total: up + down, ms };
  } finally {
    try { await adapter?.close(); } finally {
      socket?.destroy();
      meter.close();
    }
  }
}

function median(samples, key) {
  const values = samples.map((x) => x[key]).sort((a, b) => a - b);
  return Number(((values[rounds / 2 - 1] + values[rounds / 2]) / 2).toFixed(2));
}

const results = [];
let server;
try {
  fs.mkdirSync(source);
  fs.mkdirSync(root);
  const negotiated = [];
  server = await startSftpServer({
    root, ...credentials, algorithms: { compress: ["none", "zlib@openssh.com"] },
    onHandshake: ({ cs, sc }) => negotiated.push([cs.compress, sc.compress]),
  });
  for (const [name, files] of cases) {
    files.forEach((bytes, i) => fs.writeFileSync(path.join(source, String(i)), bytes));
    const samples = { off: [], on: [] };
    // Omit one warm-up pair. Balance which mode runs first.
    for (let round = -1; round < rounds; round++) {
      for (const enabled of round % 2 ? [true, false] : [false, true]) {
        const sample = await measure(server, negotiated, enabled, files);
        if (round >= 0) samples[enabled ? "on" : "off"].push(sample);
      }
    }
    const summary = Object.fromEntries(Object.entries(samples).map(([mode, runs]) =>
      [mode, { bytes: median(runs, "total"), ms: median(runs, "ms") }]));
    results.push({ name, inputBytes: files.reduce((n, file) => n + file.length, 0), summary, samples });
  }
  console.log(JSON.stringify({ node: process.version, os: process.platform, arch: process.arch, rounds, results }, null, 2));
} finally {
  await server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
